// Checks every layer of the no-delete guardrail without needing a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, writeFile, mkdir, readFile, rename, unlink, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installFsGuard, protect } from '../lib/fs-guard.mjs';
import { checkToolCall } from '../lib/guardrails.mjs';
import { fileTools } from '../lib/file-tools.mjs';

installFsGuard();
const dir = await mkdtemp(join(tmpdir(), 'foa-guard-'));
await mkdir(join(dir, 'sub'));
await writeFile(join(dir, 'a.txt'), 'A');
await writeFile(join(dir, 'b.txt'), 'B');
await writeFile(join(dir, 'sub', 'c.txt'), 'C');
await writeFile(join(dir, 'm1.txt'), 'M1');
protect(dir);

test('fs tripwire blocks every way of deleting or overwriting a file', async () => {
  await assert.rejects(unlink(join(dir, 'a.txt')), { code: 'EGUARDRAIL' });
  await assert.rejects(rm(join(dir, 'sub'), { recursive: true, force: true }), { code: 'EGUARDRAIL' });
  await assert.rejects(rmdir(join(dir, 'sub'), { recursive: true }), { code: 'EGUARDRAIL' });
  await assert.rejects(rename(join(dir, 'a.txt'), join(dir, 'b.txt')), { code: 'EGUARDRAIL' });
  await assert.rejects(writeFile(join(dir, 'a.txt'), 'oops'), { code: 'EGUARDRAIL' });
  assert.throws(() => fs.unlinkSync(join(dir, 'a.txt')), { code: 'EGUARDRAIL' });
  assert.throws(() => fs.rmSync(dir, { recursive: true }), { code: 'EGUARDRAIL' });
  assert.throws(() => fs.truncateSync(join(dir, 'b.txt')), { code: 'EGUARDRAIL' });
  assert.throws(() => fs.copyFileSync(join(dir, 'a.txt'), join(dir, 'b.txt')), { code: 'EGUARDRAIL' });
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'A');
  assert.equal(await readFile(join(dir, 'b.txt'), 'utf8'), 'B');
});

test('fs tripwire still allows safe moves to a free name and reads', async () => {
  await rename(join(dir, 'a.txt'), join(dir, 'a2.txt'));
  await rename(join(dir, 'a2.txt'), join(dir, 'a.txt'));
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'A');
});

test('harness hook refuses delete-like and unknown tools, and enforces step order', () => {
  const job = { phase: 'organize', snapshotSaved: true };
  assert.match(checkToolCall(job, 'files__delete_file', { path: 'a.txt' }), /never allowed/);
  assert.match(checkToolCall(job, 'files.unlink', {}), /never allowed/);
  assert.match(checkToolCall(job, 'shell.run', {}), /Unknown tool/);
  assert.match(checkToolCall({ phase: 'flatten', snapshotSaved: false }, 'files.move_file', { from: 'x/a', to: 'a' }), /snapshot/);
  assert.match(checkToolCall({ phase: 'flatten', snapshotSaved: true }, 'files.move_file', { from: 'x/a', to: 'y/a' }), /top level/);
  assert.match(checkToolCall(job, 'files.move_file', { from: 'a', to: 'a2' }), /sub-folder/);
  assert.equal(checkToolCall(job, 'files__move_file', { from: 'a', to: 'Docs/a' }), null);
  assert.equal(checkToolCall({ phase: 'read', snapshotSaved: false }, 'files.list_directory', { path: '.' }), null);
});

test('file tools stay inside the folder and never overwrite or remove non-empty folders', async () => {
  const { registration } = await fileTools({ directory: dir });
  const t = registration.tools;
  const ctx = { signal: new AbortController().signal, workspace: dir, progress: async () => {}, sessionId: 's', callId: 'c' };
  await assert.rejects(t.read_file.execute({ path: '../etc/passwd' }, ctx), /relative path/);
  await assert.rejects(t.read_file.execute({ path: '/etc/passwd' }, ctx), /relative path/);
  await assert.rejects(t.move_file.execute({ from: 'a.txt', to: 'b.txt' }, ctx), /already exists/);
  await assert.rejects(t.remove_subdirectory.execute({ path: 'sub' }, ctx), /not empty/);
  await assert.rejects(t.move_file.execute({ from: 'sub', to: 'sub2' }, ctx), /folder/);
  assert.equal(await readFile(join(dir, 'b.txt'), 'utf8'), 'B');
  assert.deepEqual(Object.keys(t).sort(), ['create_subdirectory', 'list_directory', 'move_file', 'read_file', 'remove_subdirectory']);
});

test('exclusive move (link + drop old name) works, never overwrites, and the guard allows only that one unlink', async () => {
  const { moveItem } = await import('../lib/safe-ops.mjs');
  const { allowOldNameRemoval } = await import('../lib/fs-guard.mjs');
  const { lstat } = await import('node:fs/promises');
  await moveItem(join(dir, 'm1.txt'), join(dir, 'sub', 'm1.txt'));
  assert.equal(await readFile(join(dir, 'sub', 'm1.txt'), 'utf8'), 'M1');
  await assert.rejects(lstat(join(dir, 'm1.txt')), { code: 'ENOENT' });
  // Destination taken: refused, both files untouched.
  await assert.rejects(moveItem(join(dir, 'a.txt'), join(dir, 'b.txt')), { code: 'EEXIST' });
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'A');
  assert.equal(await readFile(join(dir, 'b.txt'), 'utf8'), 'B');
  // A permission for a file whose data has no other name is useless: still blocked.
  allowOldNameRemoval(join(dir, 'a.txt'), await lstat(join(dir, 'a.txt')));
  await assert.rejects(unlink(join(dir, 'a.txt')), { code: 'EGUARDRAIL' });
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'A');
});

test('memory and questions: only folder-name preferences, no secrets/PII, never forget, 2-3 options', () => {
  const job = { phase: 'organize', snapshotSaved: true };
  assert.equal(checkToolCall(job, 'memory_search', { query: 'folder-name preference' }), null);
  assert.equal(checkToolCall({ ...job, phase: 'read' }, 'memory_search', { query: 'x' }), null);
  assert.equal(checkToolCall(job, 'memory_remember', { summary: 'folder-name preference: images', content: 'Use the folder name "Photos".' }), null);
  assert.match(checkToolCall({ ...job, phase: 'read' }, 'memory_remember', { summary: 'folder pref', content: 'x' }), /not available/);
  assert.match(checkToolCall(job, 'memory_remember', { summary: 'note', content: 'the user likes cats' }), /Only folder-naming/);
  assert.match(checkToolCall(job, 'memory_remember', { summary: 'folder pref', content: 'folder for SSN: 123-45-6789' }), /personal information/);
  assert.match(checkToolCall(job, 'memory_forget', { id: 'm1', expected_revision: 1 }), /not removed/);
  assert.equal(checkToolCall(job, 'ask_user', { question: 'Name?', options: ['Images', 'Photos'] }), null);
  assert.match(checkToolCall(job, 'ask_user', { question: 'Name?', options: ['A', 'B', 'C', 'D'] }), /2 or 3/);
  assert.match(checkToolCall({ ...job, questionsAsked: 5 }, 'ask_user', { question: 'Name?', options: ['A', 'B'] }), /already asked/);
});
