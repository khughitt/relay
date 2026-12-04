// @ts-check
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Whether the module at `url` is the process's entry script. Both sides are resolved: either one
 * can name a symlink (argv[1] by default, the module URL under --preserve-symlinks-main). An
 * argv[1] that names no file (`node -e` with arguments, `node -`) is not an entry.
 * @param {string} url the caller's import.meta.url
 */
export function isEntry(url) {
  if (!process.argv[1]) return false;
  let entry;
  try { entry = realpathSync(process.argv[1]); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(/** @type {string} */ (/** @type {NodeJS.ErrnoException} */ (error).code))) return false;
    throw error;
  }
  return realpathSync(fileURLToPath(url)) === entry;
}
