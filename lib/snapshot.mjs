// Pre-organization snapshot (a plain text file) and the deterministic Revert
// that reads it back. Revert does not use the model: it finds every original
// item again by its inode (renames keep it), moves it back to its original path,
// recreates the original folders and removes only the empty folders the agent
// created. It uses the same no-delete primitives as the agent's tools.

import { mkdir, readFile, readdir, writeFile, lstat, rmdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { scanTree, APP_RESERVED_PREFIX } from './scan.mjs';
import { moveItem } from './safe-ops.mjs';

const JSON_BEGIN = '----- BEGIN MACHINE-READABLE SNAPSHOT (used by Revert, do not edit) -----';
const JSON_END = '----- END MACHINE-READABLE SNAPSHOT -----';

function renderTree(scan) {
  const lines = [];
  const all = [...scan.dirs.map(d => ({ path: d, dir: true })), ...scan.items.map(i => ({ ...i, dir: false }))]
    .sort((a, b) => a.path.localeCompare(b.path));
  for (const entry of all) {
    const depth = entry.path.split('/').length - 1;
    const name = entry.path.split('/').pop();
    const suffix = entry.dir ? '/' : entry.type === 'package' ? '/  [bundle]' : entry.type === 'symlink' ? '  [symlink]' : `  (${entry.size} bytes)`;
    lines.push(`${'    '.repeat(depth)}${name}${suffix}`);
  }
  return lines.join('\n');
}

export async function takeSnapshot({ root, snapshotDir, runId }) {
  const scan = await scanTree(root);
  const createdAt = new Date().toISOString();
  const data = { version: 1, runId, root, createdAt, dirs: scan.dirs, items: scan.items, metadata: scan.metadata, skipped: scan.skipped };
  const text = [
    'File Organizer Agent: folder structure snapshot',
    `Folder:   ${root}`,
    `Taken:    ${createdAt}`,
    `Run:      ${runId}`,
    `Contents: ${scan.items.length} item(s) in ${scan.dirs.length} sub-folder(s)`,
    '',
    'Original structure:',
    renderTree(scan) || '(empty)',
    '',
    JSON_BEGIN,
    JSON.stringify(data, null, 1),
    JSON_END,
    '',
  ].join('\n');
  await mkdir(snapshotDir, { recursive: true });
  const stamp = createdAt.replace(/[:.]/g, '-');
  const file = join(snapshotDir, `snapshot-${stamp}-${runId.slice(0, 8)}.txt`);
  await writeFile(file, text, { flag: 'wx' });
  return { file, data, scan };
}

export async function readSnapshot(file) {
  const text = await readFile(file, 'utf8');
  const reverted = /\nReverted at ([^:]+:[^:]+:[^:]+?):/.exec(text.slice(text.indexOf('----- END')))?.[1] ?? null;
  const start = text.indexOf(JSON_BEGIN);
  const end = text.indexOf(JSON_END);
  if (start < 0 || end < 0) throw new Error('Snapshot file is missing its machine-readable section');
  return { ...JSON.parse(text.slice(start + JSON_BEGIN.length, end)), reverted };
}

export async function listSnapshots(snapshotDir, root) {
  let names = [];
  try { names = await readdir(snapshotDir); } catch { return []; }
  const result = [];
  for (const name of names.filter(n => n.startsWith('snapshot-') && n.endsWith('.txt'))) {
    try {
      const data = await readSnapshot(join(snapshotDir, name));
      if (!root || data.root === root) result.push({ file: join(snapshotDir, name), root: data.root, createdAt: data.createdAt,
        runId: data.runId, items: data.items.length, dirs: data.dirs.length, reverted: data.reverted ?? null });
    } catch { /* ignore unreadable files */ }
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function exists(path) { try { await lstat(path); return true; } catch { return false; } }

/** Put everything back where the snapshot says it was. `emit` reports each step. */
export async function revert({ snapshotFile, metadataArchive, emit = () => {} }) {
  const snap = await readSnapshot(snapshotFile);
  const root = snap.root;
  if (!(await lstat(root)).isDirectory()) throw new Error(`Folder ${root} no longer exists`);

  const current = await scanTree(root);
  const whereNow = new Map(current.items.map(item => [item.id, item.path]));
  const report = { restored: 0, alreadyInPlace: 0, missing: [], keptAside: [], newItemsLeft: [], foldersRecreated: 0, foldersRemoved: 0, metadataRestored: 0 };

  // 1. Move every displaced original item into a hidden staging folder first, so
  //    that no item's original path can be blocked by another original item.
  const staging = join(root, `${APP_RESERVED_PREFIX}revert-${randomUUID().slice(0, 8)}`);
  await mkdir(staging);
  const staged = [];
  for (const [index, item] of snap.items.entries()) {
    const now = whereNow.get(item.id);
    if (!now) { report.missing.push(item.path); emit({ type: 'warn', text: `Not found any more: ${item.path}` }); continue; }
    whereNow.delete(item.id);
    if (now === item.path) { report.alreadyInPlace++; continue; }
    const tmp = join(staging, String(index));
    await moveItem(join(root, now), tmp);
    staged.push({ item, tmp, from: now });
  }
  report.newItemsLeft = [...whereNow.values()];

  // 2. Recreate the original folder tree.
  for (const dir of snap.dirs) {
    const abs = join(root, dir);
    if (!(await exists(abs))) { await mkdir(abs, { recursive: true }); report.foldersRecreated++; emit({ type: 'tool', tool: 'revert.create_subdirectory', args: { path: dir } }); }
  }

  // 3. Move each staged item to its original path.
  for (const { item, tmp, from } of staged) {
    let target = join(root, item.path);
    await mkdir(dirname(target), { recursive: true });
    if (await exists(target)) {
      // Something new now occupies the original name. Keep both: never overwrite.
      const dot = item.path.lastIndexOf('.');
      const alt = dot > item.path.lastIndexOf('/') ? `${item.path.slice(0, dot)} (restored)${item.path.slice(dot)}` : `${item.path} (restored)`;
      target = join(root, alt);
      report.keptAside.push(alt);
    }
    await moveItem(tmp, target);
    report.restored++;
    emit({ type: 'tool', tool: 'revert.move_file', args: { from, to: target.slice(root.length + 1) } });
  }
  await rmdir(staging);

  // 4. Put archived OS metadata files back where they were.
  for (const rel of snap.metadata) {
    const archived = join(metadataArchive, rel);
    const target = join(root, rel);
    if (await exists(archived) && !(await exists(target)) && await exists(dirname(target))) {
      await moveItem(archived, target); report.metadataRestored++;
    }
  }

  // 5. Remove folders that did not exist originally, deepest first, only if empty.
  const original = new Set(snap.dirs);
  const after = await scanTree(root);
  for (const dir of after.dirs.sort((a, b) => b.split('/').length - a.split('/').length)) {
    if (original.has(dir)) continue;
    try { await rmdir(join(root, dir)); report.foldersRemoved++; emit({ type: 'tool', tool: 'revert.remove_subdirectory', args: { path: dir } }); }
    catch { /* not empty (new files were added): keep it */ }
  }

  // Mark the snapshot as used (append-only note; the original content is kept).
  const text = await readFile(snapshotFile, 'utf8');
  await writeFile(snapshotFile, text + `\nReverted at ${new Date().toISOString()}: ${report.restored} item(s) moved back.\n`);
  return report;
}
