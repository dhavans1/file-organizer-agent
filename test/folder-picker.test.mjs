import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickerCommand, chooseFolder } from '../lib/folder-picker.mjs';
import { tmpdir } from 'node:os';

test('macOS uses AppleScript choose folder, with the start folder as an argument (not in the script)', () => {
  const start = tmpdir();
  const { command, args } = pickerCommand('darwin', start);
  assert.equal(command, 'osascript');
  assert.ok(args.includes('activate'));
  assert.ok(args.some(a => a.includes('choose folder')));
  assert.equal(args.at(-1), start);
  assert.ok(!args.slice(0, -1).some(a => a.includes(start)));
});

test('a missing start folder is simply not used', () => {
  const { args } = pickerCommand('darwin', '/no/such/folder');
  assert.ok(!args.includes('/no/such/folder'));
});

test('Windows and Linux have a dialog command', () => {
  assert.equal(pickerCommand('win32', null).command, 'powershell.exe');
  assert.equal(pickerCommand('linux', null).command, 'zenity');
});

test('with no dialog program installed, a clear error is returned', async () => {
  await assert.rejects(chooseFolder(null, 'linux'), /Type the folder path instead/);
});
