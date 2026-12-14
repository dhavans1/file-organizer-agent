import { test } from 'node:test';
import assert from 'node:assert/strict';
import { portableName } from '../lib/file-tools.mjs';

test('folder and file names must work on Windows too', () => {
  for (const ok of ['Invoices', 'report (2).pdf', 'Fotos 2024', 'Confidential', '.env']) assert.ok(portableName(ok), ok);
  for (const bad of ['a:b', 'what?', 'CON', 'nul.txt', 'Docs.', 'Docs ', 'x|y', 'a*b']) assert.ok(!portableName(bad), bad);
});
