// @ts-check
// What the contract probe reads from the host: each probed harness's binary and version on PATH, each run-only
// harness's binary from its own resolution, a binary's sha256, the preflight that names a missing prerequisite
// (an established cause), and this checkout's committed route record. Nothing here changes the host.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { validateQualification } from '../../../src/install/qualification.js';
import { checkoutIdentity } from '../probes/cli.mjs';
import { versionIn } from '../live.mjs';
import { resolveBinary } from '../probes/agy.mjs';

/** The harnesses the probe runs, the command each is on PATH as, and the session modes it automates. */
export const PROBED = Object.freeze({
  'claude-code': Object.freeze({ command: 'claude', modes: Object.freeze(['interactive', 'print']) }),
  codex: Object.freeze({ command: 'codex', modes: Object.freeze(['interactive', 'print']) }),
});

/**
 * The harnesses only a manual `run` takes (never `watch` or the timers), each with its session modes and how its
 * binary resolves. agy's binary is --harness-bin, else $AGY_BIN, else ~/.local/share/agy/agy, and must be an ELF
 * executable (probes/agy.mjs resolveBinary): PATH is never searched, since `agy` there is hq's launcher script.
 * `binary` returns the real path or throws.
 * @type {Readonly<Record<string, Readonly<{modes: readonly string[], binary: (options: {harnessBin?: string, env: Record<string, string|undefined>}) => string}>>>}
 */
export const RUNNABLE = Object.freeze({
  agy: Object.freeze({ modes: Object.freeze(['interactive', 'print']), binary: ({ harnessBin, env }) => resolveBinary({ harnessBin, env }) }),
});

/** The sha256 of a file's bytes (a symlink is followed), as lowercase hex. @param {string} file */
export const sha256Of = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** The executable a name resolves to on this PATH, or null. @param {string} name @param {string|undefined} path */
export function which(name, path) {
  for (const dir of (path ?? '').split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    try { accessSync(join(dir, name), constants.X_OK); return join(dir, name); } catch {}
  }
  return null;
}

/**
 * A harness binary's version from `--version` (live.mjs versionIn), run with a scratch HOME and an environment
 * built key by key. A failure keeps the harness's own output verbatim.
 * @param {string} binary @param {string|undefined} path @returns {{version: string}|{error: string}}
 */
export function readVersion(binary, path) {
  const home = mkdtempSync(join(tmpdir(), 'relay-contract-version-'));
  try {
    const result = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 15000,
      env: { PATH: path ?? '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } });
    const version = versionIn(result.stdout ?? '');
    if (result.status === 0 && version) return { version };
    return { error: `${binary} --version exited ${result.status ?? result.signal}${result.error ? ` (${result.error.message})` : ''}: ${`${result.stdout ?? ''}${result.stderr ?? ''}`.trim() || 'no output'}` };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** How the probe's cause begins when the harness's own `--version` fails (an established cause). */
export const HARNESS_ERROR = 'harness error';

/**
 * Whether a recorded harness error still holds: `--version` is read again and still fails. Any other cause is
 * the preflight's to recheck, so this answers false for it.
 * @param {{cause: string, binary: string, path: string|undefined}} options
 */
export function harnessErrorHolds({ cause, binary, path }) {
  return cause.startsWith(`${HARNESS_ERROR} `) && 'error' in readVersion(binary, path);
}

/**
 * Each probed harness with its binary on PATH and its version (or the verbatim error reading it). A harness
 * not on PATH is listed with a null binary: whether that matters (the host has evidence or cutovers for it)
 * is the detection pass's call.
 * @param {NodeJS.ProcessEnv} env @returns {{harness: string, binary: string|null, version: string|null, error?: string}[]}
 */
export function detectHarnesses(env) {
  return Object.entries(PROBED).map(([harness, { command }]) => {
    const binary = which(command, env.PATH);
    if (binary === null) return { harness, binary, version: null, error: `${command} is not on PATH (${env.PATH ?? ''})` };
    const read = readVersion(binary, env.PATH);
    return { harness, binary, ...('version' in read ? { version: read.version } : { version: null, error: read.error }) };
  });
}

/**
 * Each run-only harness with its binary from RUNNABLE's own resolution (never PATH) and its version (or the
 * verbatim error). A binary that does not resolve is listed with a null binary and the resolution's error.
 * @param {NodeJS.ProcessEnv} env @returns {{harness: string, binary: string|null, version: string|null, error?: string}[]}
 */
export function detectRunnable(env) {
  return Object.entries(RUNNABLE).map(([harness, runnable]) => {
    let binary;
    try { binary = runnable.binary({ env }); }
    catch (error) { return { harness, binary: null, version: null, error: error instanceof Error ? error.message : String(error) }; }
    const read = readVersion(binary, env.PATH);
    return { harness, binary, ...('version' in read ? { version: read.version } : { version: null, error: read.error }) };
  });
}

/**
 * The preflight before a run: every prerequisite the run needs, the first one missing named as an
 * established cause, then the recorded cause of the attempt a retry follows (`cause`), rechecked: a
 * harness `--version` error is read again. `wrapped` runs launch the probe under bwrap themselves (the
 * timer's pass).
 * @param {{harness: string, mode: string, binary: string, path: string|undefined, checkout: string, wrapped: boolean, cause: string|null}} options
 * @returns {import('./attempts.mjs').Preflight}
 */
export function preflight({ harness, mode, binary, path, checkout, wrapped, cause }) {
  const refuse = (/** @type {string} */ cause) => /** @type {const} */ ({ ok: false, cause, established: true });
  if (wrapped && which('bwrap', path) === null) return refuse('bwrap is not on PATH');
  if (mode === 'interactive' && which('tmux', path) === null) return refuse('tmux is not on PATH');
  try { accessSync(binary, constants.X_OK); } catch { return refuse(`the ${harness} binary ${binary} is not executable`); }
  if (checkoutIdentity(checkout, ['bin', 'src', 'package.json']).dirty) return refuse(`the relay checkout ${checkout} has uncommitted runtime changes (bin, src or package.json)`);
  if (cause !== null && harnessErrorHolds({ cause, binary, path })) return refuse(`the recorded cause still holds: ${cause}`);
  return { ok: true };
}

/** This checkout's committed HookQualification record for a harness, or null when it has none. @param {string} checkout @param {string} harness */
export function committedRecord(checkout, harness) {
  const value = JSON.parse(readFileSync(join(checkout, 'docs/evidence/hook-transport/route-status.json'), 'utf8'));
  const record = (value.records ?? []).find((/** @type {any} */ entry) => entry.harness === harness);
  return record ? validateQualification(record) : null;
}
