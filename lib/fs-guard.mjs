// Process-wide "never delete a file" tripwire.
//
// This is the lowest layer of the no-delete guardrail. Once installed, every
// Node filesystem primitive that can destroy file data is wrapped. If the
// target path is inside a protected directory (the folder being organized),
// the call throws instead of running. It does not matter who calls it: a tool
// callback, a bug in this app, or a future tool someone adds by mistake.
//
// Blocked inside protected directories:
//   unlink, rm, recursive rmdir, truncate, writeFile/appendFile/copyFile/cp
//   onto any path, open() with write/truncate flags, and rename() onto an
//   existing path (that would silently replace a file).
// Allowed: reads, mkdir, rename to a free path, non-recursive rmdir (the OS
// refuses to remove a directory that still has anything in it), and one narrow
// unlink: dropping a file's OLD name right after safe-ops hard-linked it at its
// new name (same inode, link count >= 2), so no file data can be lost.

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve, relative, isAbsolute, sep } from 'node:path';

const protectedRoots = new Set();
let installed = false;

export class DeletionBlockedError extends Error {
  constructor(operation, path) {
    super(`Guardrail: "${operation}" is blocked inside the organized folder (${path}). This app never deletes or overwrites files.`);
    this.code = 'EGUARDRAIL';
  }
}

// path -> "dev:ino" of a file that safe-ops just hard-linked under a new name.
const oldNames = new Map();
export function allowOldNameRemoval(path, stat) { oldNames.set(resolve(path), `${stat.dev}:${stat.ino}`); }

function isDroppingOldName(path) {
  const expected = oldNames.get(path);
  if (!expected) return false;
  oldNames.delete(path); // one use only
  try {
    const stat = fs.lstatSync(path, { bigint: true });
    return stat.isFile() && `${stat.dev}:${stat.ino}` === expected && stat.nlink >= 2n;
  } catch { return false; }
}

export function protect(directory) { protectedRoots.add(resolve(directory)); }
export function unprotect(directory) { protectedRoots.delete(resolve(directory)); }

function toPath(value) {
  if (value == null || typeof value === 'number') return null; // file descriptors
  if (value instanceof URL) return resolve(decodeURIComponent(value.pathname));
  return resolve(String(value));
}

export function isProtected(value) {
  const path = toPath(value);
  if (!path) return false;
  for (const root of protectedRoots) {
    const rel = relative(root, path);
    if (rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))) return true;
  }
  return false;
}

function exists(path) {
  try { fs.lstatSync(path); return true; } catch { return false; }
}

const WRITE_FLAGS = /[wa+]/;

export function installFsGuard() {
  if (installed) return;
  installed = true;
  const p = fs.promises;

  const block = (name, pathArgs, extraCheck) => (original) => function guarded(...args) {
    for (const index of pathArgs) {
      if (isProtected(args[index]) && (!extraCheck || extraCheck(args))) {
        if (name.endsWith('unlink') && isDroppingOldName(toPath(args[index]))) continue;
        const error = new DeletionBlockedError(name, toPath(args[index]));
        const callback = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : null;
        if (callback) { process.nextTick(callback, error); return; }
        if (original.constructor.name === 'AsyncFunction' || name.startsWith('promises.')) return Promise.reject(error);
        throw error;
      }
    }
    return original.apply(this, args);
  };

  const recursive = args => args.some(a => a && typeof a === 'object' && a.recursive);
  const destinationTaken = args => exists(toPath(args[1]));
  const writeFlag = args => typeof args[1] === 'string' && WRITE_FLAGS.test(args[1]);

  const rules = [
    ['unlink', [0]], ['unlinkSync', [0]], ['rm', [0]], ['rmSync', [0]],
    ['rmdir', [0], recursive], ['rmdirSync', [0], recursive],
    ['truncate', [0]], ['truncateSync', [0]],
    ['writeFile', [0]], ['writeFileSync', [0]], ['appendFile', [0]], ['appendFileSync', [0]],
    ['copyFile', [1]], ['copyFileSync', [1]], ['cp', [1]], ['cpSync', [1]],
    ['rename', [1], destinationTaken], ['renameSync', [1], destinationTaken],
    ['open', [0], writeFlag], ['openSync', [0], writeFlag],
    ['createWriteStream', [0]],
  ];
  for (const [name, indexes, check] of rules) {
    if (typeof fs[name] === 'function') fs[name] = block(name, indexes, check)(fs[name]);
  }
  const promiseRules = [
    ['unlink', [0]], ['rm', [0]], ['rmdir', [0], recursive], ['truncate', [0]],
    ['writeFile', [0]], ['appendFile', [0]], ['copyFile', [1]], ['cp', [1]],
    ['rename', [1], destinationTaken], ['open', [0], writeFlag],
  ];
  for (const [name, indexes, check] of promiseRules) {
    if (typeof p[name] === 'function') p[name] = block('promises.' + name, indexes, check)(p[name]);
  }
  // Make `import { unlink } from 'node:fs/promises'` see the wrapped versions too.
  syncBuiltinESMExports();
}
