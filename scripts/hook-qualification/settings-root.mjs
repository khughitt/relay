// @ts-check
// The Git repository that tracks the harness settings files: hq's `local`, a separate Git root inside the hq
// checkout. Freezing resolves the live file there, and wiring reads the recorded commit's, at a path relative
// to that root, so the identity is that repository's own commit and blob, never the outer hq checkout's.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, join, normalize, sep } from 'node:path';

/** @param {boolean} ok @param {string} message @returns {asserts ok} */
function requireThat(ok, message) { if (!ok) throw new Error(message); }

/**
 * The settings root, which must be the top level of its own Git repository, for a path relative to it: a
 * path that resolves only in an enclosing repository is refused.
 * @param {string} root @param {string} path @returns {{repo: string, git: (...args: string[]) => string}}
 */
function settingsRoot(root, path) {
  const repo = realpathSync(root);
  const git = (/** @type {string[]} */ ...args) => execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '-C', repo, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  requireThat(git('rev-parse', '--show-toplevel') === repo, '--settings-root must name the root of the Git repository that tracks the settings file');
  requireThat(typeof path === 'string' && path !== '' && path !== '.' && path === normalize(path) && !isAbsolute(path)
    && path !== '..' && !path.startsWith(`..${sep}`), 'settings path must be relative to the settings root');
  return { repo, git };
}

/**
 * The settings root and the real path of its live file, which must lie inside the root, symbolic links resolved.
 * @param {string} root @param {string} path @returns {{root: string, path: string, file: string, git: (...args: string[]) => string}}
 */
export function settingsRootFile(root, path) {
  const { repo, git } = settingsRoot(root, path);
  const file = realpathSync(join(repo, path));
  requireThat(file.startsWith(`${repo}${sep}`), 'the settings file resolves outside the settings root');
  return { root: repo, path, file, git };
}

/**
 * The settings root's commit and the committed blob of the file at that commit.
 * @param {{path: string, git: (...args: string[]) => string}} resolved @returns {{commit: string, blob: string}}
 */
export function settingsRootCommit({ path, git }) {
  const commit = git('rev-parse', 'HEAD');
  return { commit, blob: blobAt(git, commit, path) };
}

/**
 * The settings file as one recorded commit holds it, whatever the live file or a later commit says. The
 * recorded blob must be that commit's.
 * @param {string} root @param {{commit: string, path: string, blob: string}} recorded @returns {string}
 */
export function recordedSettings(root, { commit, path, blob }) {
  const { git } = settingsRoot(root, path);
  requireThat(typeof commit === 'string' && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(commit), 'the settings identity must name a full commit');
  try { git('cat-file', '-e', `${commit}^{commit}`); } catch { throw new Error(`the settings root has no commit ${commit}`); }
  const found = blobAt(git, commit, path);
  requireThat(found === blob, `${path} is blob ${found} at commit ${commit}, not the recorded ${blob}`);
  return git('show', `${commit}:${path}`);
}

/**
 * The blob of a file at a commit, which must be a regular file in that repository (not a symbolic link into another).
 * @param {(...args: string[]) => string} git @param {string} commit @param {string} path
 */
function blobAt(git, commit, path) {
  const entry = git('ls-tree', commit, '--', path);
  const match = /^(100644|100755) blob ([0-9a-f]{40,64})\t/.exec(entry);
  requireThat(match !== null, 'the settings path must name a committed regular file in the settings root');
  return match[2];
}
