// @ts-check
// How a contract probe run is held: its private run directory under relay's state directory (pruned after
// 14 days), the probe process in its own process group under a hard deadline, and the survivor check that
// ends whatever of the run is left once the group leader is gone.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from '../../../src/bus/paths.js';
import { ancestry } from '../probes/cli.mjs';
import { delay } from '../live.mjs';

/** A run's hard limit: the probe's process group is killed when it passes. */
export const DEADLINE_MS = 20 * 60 * 1000;
/** How long a raw run directory is kept; its verdict stays in the store. */
export const RETENTION_DAYS = 14;
const NAME = /-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;

/** Where raw run directories live: relay's state directory, then contract-runs/. @param {NodeJS.ProcessEnv} env */
export const runsRoot = (env) => join(paths(env).stateDir, 'contract-runs');

/** @param {string} root @param {{harness: string, version: string, mode: string, stamp: string}} run */
export const runDirOf = (root, { harness, version, mode, stamp }) => join(root, `${harness}-${version}-${mode}-${stamp}`);

/**
 * Removes the run directories older than the retention window, judged by the stamp in their name; any other
 * entry is left alone. Returns the names it removed.
 * @param {string} root @param {Date} now @param {number} [days]
 */
export function pruneRuns(root, now, days = RETENTION_DAYS) {
  if (!existsSync(root)) return [];
  const cutoff = now.getTime() - days * 86400000;
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const match = entry.isDirectory() ? NAME.exec(entry.name) : null;
    if (!match) return [];
    const [, y, mo, d, h, mi, s] = match;
    if (Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`) >= cutoff) return [];
    rmSync(join(root, entry.name), { recursive: true, force: true });
    return [entry.name];
  });
}

/** This boot's id, which tells a reservation made before a reboot from a live one. @param {string} [proc] */
export const bootId = (proc = '/proc') => readFileSync(join(proc, 'sys/kernel/random/boot_id'), 'utf8').trim();

/** Whether a process exists (EPERM still means it does). @param {number} pid */
export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM'; }
}

/** @param {string} proc @param {string} pid */
function stat(proc, pid) {
  try {
    const fields = readFileSync(join(proc, pid, 'stat'), 'utf8').replace(/^.*\) /s, '').split(' ');
    return { state: fields[0], pgrp: Number(fields[2]) };
  } catch { return null; }
}

/** @param {string} value @param {string} root */
const inside = (value, root) => value === root || value.startsWith(`${root}/`);

/**
 * The live processes a run left: members of its process group, and any process whose environment names a
 * path inside its run directory (the private tmux server and the harness it started leave the group but
 * keep their scratch HOME there). A reader of a run file (tail, an editor) keeps the operator's own
 * environment and is never counted, nor are the caller's ancestry and zombies.
 * @param {{runDir: string, pgid: number|null, proc?: string, self?: number, parent?: number}} options
 */
export function survivorsOf({ runDir, pgid, proc = '/proc', self = process.pid, parent = process.ppid }) {
  const own = ancestry(proc, self, parent), found = [];
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name) || own.has(Number(name))) continue;
    const info = stat(proc, name);
    if (!info || info.state === 'Z') continue;
    let argv = [], environ = [];
    try { argv = readFileSync(join(proc, name, 'cmdline'), 'utf8').split('\0').filter(Boolean); } catch {}
    try { environ = readFileSync(join(proc, name, 'environ'), 'utf8').split('\0').filter(Boolean).map((entry) => entry.slice(entry.indexOf('=') + 1)); } catch {}
    const reason = pgid !== null && info.pgrp === pgid ? 'process group' : environ.some((value) => inside(value, runDir)) ? 'environment' : null;
    if (reason) found.push({ pid: Number(name), reason, argv: argv.slice(0, 6) });
  }
  return found;
}

/**
 * Ends a run's survivors with SIGKILL and waits (bounded) until none is left. Returns what it found.
 * @param {{runDir: string, pgid: number|null, proc?: string}} options
 */
export async function endSurvivors({ runDir, pgid, proc = '/proc' }) {
  const found = survivorsOf({ runDir, pgid, proc });
  for (const { pid } of found) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  for (let i = 0; i < 50 && survivorsOf({ runDir, pgid, proc }).length; i++) await delay(100);
  return found;
}

/**
 * Runs the probe command in its own process group with its output in the run directory. At the deadline the
 * whole group is killed. Once the group leader has exited, every survivor is ended and recorded in
 * survivors.json.
 * @param {{argv: string[], env: Record<string, string>, runDir: string, deadlineMs?: number, proc?: string}} options
 * @returns {Promise<{code: number|null, signal: string|null, deadline: boolean, pgid: number|null, survivors: {pid: number, reason: string, argv: string[]}[], error: string|null}>}
 */
export async function supervise({ argv, env, runDir, deadlineMs = DEADLINE_MS, proc = '/proc' }) {
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const log = openSync(join(runDir, 'supervisor.log'), 'a', 0o600);
  const child = spawn(argv[0], argv.slice(1), { cwd: runDir, env, detached: true, stdio: ['ignore', log, log] });
  closeSync(log);
  let deadline = false;
  const pgid = child.pid ?? null;
  const timer = setTimeout(() => {
    deadline = true;
    if (pgid !== null) { try { process.kill(-pgid, 'SIGKILL'); } catch {} }
  }, deadlineMs);
  /** @type {[number|null, string|null]|null} */
  let exit = null, error = null;
  try { exit = /** @type {[number|null, string|null]} */ (await Promise.race([once(child, 'exit'), once(child, 'error').then(([caught]) => { throw caught; })])); }
  catch (caught) { error = caught instanceof Error ? caught.message : String(caught); }
  clearTimeout(timer);
  const survivors = await endSurvivors({ runDir, pgid, proc });
  writeFileSync(join(runDir, 'survivors.json'), `${JSON.stringify(survivors, null, 2)}\n`, { mode: 0o600 });
  return { code: exit?.[0] ?? null, signal: exit?.[1] ?? null, deadline, pgid, survivors, error };
}
