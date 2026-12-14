// Shared rules for what counts as an "item" in the organized folder, plus a
// full recursive scan used for the snapshot, the phase checks and Revert.

import { lstat, readdir } from 'node:fs/promises';
import { join, extname, basename } from 'node:path';

// macOS/Windows folder metadata. Never shown to the agent and never organized.
export const OS_METADATA = new Set(['.DS_Store', '.localized', 'Thumbs.db', 'desktop.ini', 'Icon\r']);

// Folders the app itself uses during Revert. Hidden from the agent.
export const APP_RESERVED_PREFIX = '.file-organizer-';

// Directories that the OS treats as a single document or app. Flattening their
// insides would break them, so they are moved as one unit like a file.
const PACKAGE_EXTENSIONS = new Set([
  '.app', '.bundle', '.framework', '.plugin', '.kext', '.prefpane', '.appex',
  '.photoslibrary', '.musiclibrary', '.imovielibrary', '.fcpbundle', '.logicx',
  '.xcodeproj', '.xcworkspace', '.playground', '.rtfd', '.pages', '.numbers',
  '.key', '.sparsebundle', '.pkg', '.mpkg', '.lproj', '.download', '.band',
]);

// Browser downloads that are still in progress. Moving them would break the
// download, so they are left in place and reported.
const PARTIAL_DOWNLOAD = new Set(['.crdownload', '.part', '.partial', '.download', '.opdownload']);

export const isOsMetadata = name => OS_METADATA.has(name);
export const isReserved = name => name.startsWith(APP_RESERVED_PREFIX);
export const isPackageDir = name => PACKAGE_EXTENSIONS.has(extname(name).toLowerCase());
export const isPartialDownload = name => PARTIAL_DOWNLOAD.has(extname(name).toLowerCase());

export const toPosix = path => path.split(/[\\/]/).join('/');
const key = stat => `${stat.dev}:${stat.ino}`;

/**
 * Walk `root` and classify everything below it.
 * items:     files, symlinks and package directories (the things that get organized)
 * dirs:      ordinary sub-directories (relative paths)
 * metadata:  OS metadata files (relative paths)
 * skipped:   in-progress downloads
 * Each item carries its inode identity so it can be found again after a rename.
 */
export async function scanTree(root) {
  const result = { items: [], dirs: [], metadata: [], skipped: [] };
  async function walk(relDir) {
    const absDir = relDir ? join(root, relDir) : root;
    const entries = await readdir(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = join(absDir, entry.name);
      if (isReserved(entry.name) && !relDir) continue;
      if (isOsMetadata(entry.name)) { result.metadata.push(rel); continue; }
      const stat = await lstat(abs, { bigint: true });
      if (isPartialDownload(entry.name)) { result.skipped.push(rel); continue; }
      if (stat.isDirectory() && !isPackageDir(entry.name)) {
        result.dirs.push(rel);
        await walk(rel);
        continue;
      }
      const type = stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'package' : 'file';
      result.items.push({
        path: rel, name: basename(rel), type,
        size: Number(stat.size), modified: new Date(Number(stat.mtimeMs)).toISOString(),
        id: key(stat),
      });
    }
  }
  await walk('');
  return result;
}

/** Items directly at the root (not in any sub-directory). */
export const rootItems = scan => scan.items.filter(item => !item.path.includes('/'));
/** Items that are inside at least one sub-directory. */
export const nestedItems = scan => scan.items.filter(item => item.path.includes('/'));
