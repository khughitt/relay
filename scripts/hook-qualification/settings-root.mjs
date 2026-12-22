// @ts-check
// The Git repository that tracks a harness settings file: hq's `local` for agy's hooks file, a separate Git
// root inside the hq checkout. Freezing and per-host wiring resolve the file there, at a path relative to
// that root, so the identity is that repository's own commit and blob, never the outer hq checkout's.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, sep } from 'node:path';

/** @param {boolean} ok @param {string} message @returns {asserts ok} */
function requireThat(ok, message) { if (!ok) throw new Error(message); }

/**
 * The settings root and the real path of its file. The root must be the top level of its own Git
 * repository, and the file, symbolic links resolved, must lie inside it: a path that resolves only in an
 * enclosing repository is refused.
 * @param {string} root @param {string} path @returns {{root: string, path: string, file: string, git: (...args: string[]) => string}}
 */
export function settingsRootFile(root, path) {
  const repo = realpathSync(root);
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '-C', repo, ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  requireThat(git('rev-parse', '--show-toplevel') === repo, '--settings-root must name the root of the Git repository that tracks the settings file');
  requireThat(typeof path === 'string' && path !== '' && path !== '.' && path === normalize(path) && !isAbsolute(path)
    && path !== '..' && !path.startsWith(`..${sep}`), 'settings path must be relative to the settings root');
  const file = realpathSync(join(repo, path));
  requireThat(file.startsWith(`${repo}${sep}`), 'the settings file resolves outside the settings root');
  return { root: repo, path, file, git };
}

/**
 * The settings root's commit and the committed blob of the file at that commit, which must be a regular
 * file in that repository (not a symbolic link into another).
 * @param {{path: string, git: (...args: string[]) => string}} resolved @returns {{commit: string, blob: string}}
 */
export function settingsRootCommit({ path, git }) {
  const commit = git('rev-parse', 'HEAD');
  const entry = git('ls-tree', commit, '--', path);
  const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t/.exec(entry);
  requireThat(match !== null, 'the settings path must name a committed regular file in the settings root');
  return { commit, blob: match[2] };
}
