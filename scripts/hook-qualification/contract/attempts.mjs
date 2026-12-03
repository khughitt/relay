// @ts-check
// Contract probe attempts: the reservation a run makes in the host contract store before it launches a
// harness, its outcome, the cap of two per harness version and mode, and the recorded resets that lift it.
import { randomBytes } from 'node:crypto';
import { updateStore } from '../../../src/qualification/index.js';

/** The most attempts a harness version and mode gets before someone resets the cap. */
export const MAX_ATTEMPTS = 2;
export const OUTCOMES = Object.freeze(['running', 'completed', 'failed-to-run', 'deadline', 'interrupted']);

/**
 * @typedef {{id: string, started: string, ended: string|null, outcome: string, cause: string|null, established: boolean,
 *   pid: number, bootId: string, by: string, runDir: string}} Attempt
 * @typedef {{ok: true}|{ok: false, cause: string, established: true}} Preflight
 * @typedef {{bootId: string, alive: (pid: number) => boolean}} Liveness
 */

/** A compact UTC stamp for ids and run directory names: 20261203T113600Z. @param {Date} date */
export const stamp = (date) => date.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');

/** @param {import("../../../src/types.js").ContractStore} store @param {string} version @param {string} mode @returns {Attempt[]} */
const listOf = (store, version, mode) => /** @type {Attempt[]} */ (store.attempts[version]?.[mode] ?? []);

/** The attempts that count toward the cap: every one at this version and mode that no reset set aside. @param {import("../../../src/types.js").ContractStore} store @param {string} version @param {string} mode */
export function countedAttempts(store, version, mode) {
  const aside = new Set(store.resets.filter((reset) => reset.version === version && reset.mode === mode).flatMap((reset) => reset.attempts));
  return listOf(store, version, mode).filter((attempt) => !aside.has(attempt.id));
}

/**
 * Whether a mode at a version may run now, from its counted attempts and the current preflight: no
 * completed or running attempt, fewer than two attempts, and a single earlier attempt only when it failed
 * on an established cause that no longer holds (the preflight passes again).
 * @param {Attempt[]} attempts @param {Preflight} preflight @returns {{eligible: boolean, reason: string, exhausted: boolean}}
 */
export function eligibility(attempts, preflight) {
  const no = (/** @type {string} */ reason, exhausted = false) => ({ eligible: false, reason, exhausted });
  const completed = attempts.find((attempt) => attempt.outcome === 'completed');
  if (completed) return no(`attempt ${completed.id} completed`);
  const running = attempts.find((attempt) => attempt.outcome === 'running');
  if (running) return no(`attempt ${running.id} is running (pid ${running.pid})`);
  if (attempts.length >= MAX_ATTEMPTS) return no(`attempts exhausted (${attempts.length} of ${MAX_ATTEMPTS})`, true);
  if (attempts.length === 1) {
    const [last] = attempts;
    if (!last.established) return no(`attempt ${last.id} ended ${last.outcome} without an established cause, so it is not retried`);
    if (!preflight.ok) return no(`waiting for: ${preflight.cause}`);
    return { eligible: true, reason: `retry: the cause of attempt ${last.id} (${last.cause}) no longer holds`, exhausted: false };
  }
  return { eligible: true, reason: 'first attempt', exhausted: false };
}

/**
 * Marks every running attempt whose reserving process is gone (its pid is not alive, or the boot id
 * differs) interrupted, in place. Returns what it marked.
 * @param {import("../../../src/types.js").ContractStore} store @param {Liveness} liveness @param {string} now
 */
export function sweepInterrupted(store, { bootId, alive }, now) {
  /** @type {{version: string, mode: string, attempt: Attempt}[]} */
  const marked = [];
  for (const [version, modes] of Object.entries(store.attempts)) {
    for (const [mode, list] of Object.entries(modes)) {
      for (const attempt of /** @type {Attempt[]} */ (list)) {
        if (attempt.outcome !== 'running' || (attempt.bootId === bootId && alive(attempt.pid))) continue;
        Object.assign(attempt, { outcome: 'interrupted', ended: now, established: false,
          cause: attempt.bootId === bootId ? `the process that reserved it (pid ${attempt.pid}) is gone` : `the host rebooted since it was reserved (boot ${attempt.bootId})` });
        marked.push({ version, mode, attempt });
      }
    }
  }
  return marked;
}

/**
 * Under the store lock: marks interrupted attempts, applies a reset when one is given (it sets aside every
 * counted attempt of this version and mode and records who authorized it), checks eligibility and, when
 * eligible, appends the attempt as running with this process's pid and boot id. The store write is flushed
 * to disk before the lock is released, so a crash after launch always leaves a counted attempt.
 * @param {{file: string, harness: string, version: string, mode: string, by: string, runDir: (id: string) => string, preflight: Preflight,
 *   liveness: Liveness, pid: number, now: Date, reset?: {authority: string} | null}} options
 * @returns {Promise<{attempt: Attempt|null, reason: string, exhausted: boolean, interrupted: {version: string, mode: string, attempt: Attempt}[]}>}
 */
export async function reserveAttempt({ file, harness, version, mode, by, runDir, preflight, liveness, pid, now, reset = null }) {
  const at = now.toISOString();
  /** @type {Attempt|null} */
  let attempt = null;
  let reason = '', exhausted = false;
  /** @type {{version: string, mode: string, attempt: Attempt}[]} */
  let interrupted = [];
  await updateStore(file, harness, (store) => {
    interrupted = sweepInterrupted(store, liveness, at);
    if (reset) {
      const counted = countedAttempts(store, version, mode);
      const running = counted.find((entry) => entry.outcome === 'running');
      if (running) throw new Error(`cannot reset attempts at ${harness} ${version} ${mode}: attempt ${running.id} is running (pid ${running.pid})`);
      store.resets.push({ version, mode, at, authority: reset.authority, by, attempts: counted.map((entry) => entry.id) });
    }
    const decision = eligibility(countedAttempts(store, version, mode), preflight);
    ({ reason, exhausted } = decision);
    if (!decision.eligible) return store;
    const id = `${version}-${mode}-${stamp(now)}-${randomBytes(3).toString('hex')}`;
    attempt = { id, started: at, ended: null, outcome: 'running', cause: null, established: false, pid, bootId: liveness.bootId, by, runDir: runDir(id) };
    ((store.attempts[version] ??= {})[mode] ??= []).push(attempt);
    return store;
  });
  return { attempt, reason, exhausted, interrupted };
}

/**
 * Under the store lock: records a running attempt's outcome and, for a completed run, appends its contract
 * block as an observation with the attempt's id, in the same write.
 * @param {{file: string, harness: string, version: string, mode: string, id: string, outcome: string, cause: string|null, established: boolean,
 *   now: Date, block?: import("../../../src/types.js").ContractBlock}} options
 */
export function finishAttempt({ file, harness, version, mode, id, outcome, cause, established, now, block }) {
  if (!OUTCOMES.includes(outcome) || outcome === 'running') throw new Error(`an attempt cannot finish as ${outcome}`);
  if ((outcome === 'completed') !== (block !== undefined)) throw new Error('a completed attempt, and only a completed attempt, records a contract block');
  const at = now.toISOString();
  return updateStore(file, harness, (store) => {
    const attempt = listOf(store, version, mode).find((entry) => entry.id === id);
    if (!attempt) throw new Error(`no attempt ${id} at ${harness} ${version} ${mode}`);
    if (attempt.outcome !== 'running') throw new Error(`attempt ${id} is already ${attempt.outcome}`);
    Object.assign(attempt, { ended: at, outcome, cause, established });
    if (block) store.observations.push({ attempt: id, at, block });
    return store;
  });
}
