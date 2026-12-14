// The only filesystem mutations this app performs inside the organized folder.
// None of them can delete or overwrite a file:
//   - moveItem:        for regular files, the skill's exclusive move: hard-link
//                      the file at the new name (link() fails if that name is
//                      taken, so nothing is ever overwritten), verify it is the
//                      same file, then drop the old name. The file's data is
//                      never removed: it stays reachable through the new name.
//                      Bundles/symlinks, or disks without hard links, fall back
//                      to rename onto a name checked to be free.
//   - makeDirectory:   mkdir (never recursive over an existing file)
//   - removeEmptyDir:  rmdir, which the OS refuses unless the folder is empty
// The process-wide tripwire in fs-guard.mjs enforces the same rules again.

import { lstat, link, mkdir, readdir, rename, rmdir, unlink } from 'node:fs/promises';
import { allowOldNameRemoval } from './fs-guard.mjs';
import { dirname, join } from 'node:path';
import { isOsMetadata } from './scan.mjs';

async function exists(path) {
  try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK']);
const taken = () => Object.assign(new Error('A file or folder already exists at the destination. Choose a different name; nothing is ever overwritten.'), { code: 'EEXIST' });

export async function moveItem(source, destination) {
  // bigint: NTFS file IDs on Windows can be larger than a JS number holds.
  const stat = await lstat(source, { bigint: true });
  if (!(await exists(dirname(destination)))) throw new Error('The destination folder does not exist. Create it first.');
  if (stat.isFile()) {
    let linked = false;
    try { await link(source, destination); linked = true; }
    catch (error) {
      if (error.code === 'EEXIST') throw taken();
      if (!NO_HARD_LINKS.has(error.code)) throw error;
    }
    if (linked) {
      const after = await lstat(destination, { bigint: true });
      if (after.ino !== stat.ino || after.dev !== stat.dev) throw new Error('Move could not be verified; inspect both paths.');
      // The data now has two names. Only the old name is dropped, and the guard
      // allows exactly this one removal because another name still exists.
      allowOldNameRemoval(source, after);
      try { await unlink(source); }
      catch {
        throw Object.assign(new Error('The file now exists at both paths. Inspect them before any retry.'),
          { code: 'EPARTIAL', partial: { completed: false, destinationCreated: true, sourceRetained: true } });
      }
      return { type: 'file' };
    }
  }
  // Bundles, symlinks, or a disk without hard links: rename onto a free name.
  if (await exists(destination)) throw taken();
  await rename(source, destination);
  // Read back: the same inode must now be at the destination.
  const after = await lstat(destination, { bigint: true });
  if (after.ino !== stat.ino || after.dev !== stat.dev) throw new Error('Move could not be verified; inspect both paths.');
  return { type: stat.isDirectory() ? 'package' : stat.isSymbolicLink() ? 'symlink' : 'file' };
}

export async function makeDirectory(path) {
  if (await exists(path)) {
    const stat = await lstat(path);
    if (stat.isDirectory()) return { alreadyExisted: true };
    throw new Error('A file with that name already exists.');
  }
  await mkdir(path);
  return { alreadyExisted: false };
}

/**
 * Remove a folder only if it is empty. If the only things left are OS metadata
 * files (.DS_Store and friends), they are MOVED (never deleted) into the run's
 * archive folder so the empty folder can go, and Revert puts them back.
 */
export async function removeEmptyDir(path, relPath, metadataArchive) {
  const entries = await readdir(path);
  const others = entries.filter(name => !isOsMetadata(name));
  if (others.length) {
    const error = new Error(`Folder is not empty (${others.length} item(s) left, e.g. "${others[0]}"). Move its contents out first.`);
    error.code = 'ENOTEMPTY';
    throw error;
  }
  const archived = [];
  for (const name of entries) {
    if (!metadataArchive) throw new Error('Folder holds only system metadata files and no archive is available; left in place.');
    const target = join(metadataArchive, relPath, name);
    await mkdir(dirname(target), { recursive: true });
    try {
      await moveItem(join(path, name), target);
      archived.push(`${relPath}/${name}`);
    } catch (error) {
      if (error.code === 'EXDEV') throw new Error('Folder holds only a system metadata file on another disk; left in place rather than deleting it.');
      throw error;
    }
  }
  await rmdir(path); // non-recursive: the OS refuses if anything is still inside
  return { archivedMetadata: archived };
}
