// @ts-check
// One contract probe attempt, shared by the timer's pass and a manual run: reserve it in the store, launch
// the probe under its deadline (or record the preflight refusal), record the outcome and the run's contract
// block, then raise its alarms.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDir } from '../../../src/bus/store.js';
import { parseContractBlock } from '../../../src/install/qualification.js';
import { storePath, updateStore } from '../../../src/qualification/index.js';
import { cannotRunId, cannotRunText, clearAlarm, activeAlarms, driftAlarms, driftText, upsertAlarm, wiringOf } from './alarms.mjs';
import { countedAttempts, eligibility, finishAttempt, MAX_ATTEMPTS, reserveAttempt, stamp } from './attempts.mjs';
import { endSurvivors, pruneRuns, runDirOf, runsRoot, supervise } from './supervisor.mjs';

/**
 * Everything a pass or run takes from its host, injected so tests run without a harness. `settingsFiles` gives the
 * files a harness's wiring is judged over (alarms.mjs wiringFiles): agy's are only those declared agy=FILE.
 * @typedef {{env: NodeJS.ProcessEnv, now: () => Date, pid: number, processOps: import('./attempts.mjs').ProcessView,
 *   command: (run: {harness: string, mode: string, version: string, binary: string, runDir: string}) => string[],
 *   childEnv: (runDir: string) => Record<string, string>, deadlineMs: number, proc: string,
 *   notify: (notice: import('./alarms.mjs').Notice) => boolean, settingsFiles: (store: import("../../../src/types.js").ContractStore, harness: string) => string[],
 *   readSettings: (file: string) => string, committed: (harness: string) => any, platform: string, log: (line: string) => void,
 *   hostname: string, outsideHome: (file: string) => boolean, promoteTo: Record<string, string>}} Host
 */

/**
 * Raises the alarms a mode's state calls for, under the store lock: a drift alarm for each drift cell of the
 * block this attempt wrote, and a cannot-run alarm while the mode's latest counted attempt at this version
 * ended without completing (cleared once it completes). Notifies the alarms that are new, recording the notice.
 * @param {Host} host @param {{harness: string, version: string, mode: string, preflight: import('./attempts.mjs').Preflight, attempt?: string, block?: import("../../../src/types.js").ContractBlock}} options
 */
export async function raiseAlarms(host, { harness, version, mode, preflight, attempt, block }) {
  const file = storePath(harness, host.env), now = host.now().toISOString();
  /** @type {import('./alarms.mjs').Alarm[]} */
  const fresh = [];
  await updateStore(file, harness, (store) => {
    if (block && attempt) {
      for (const alarm of driftAlarms({ harness, block, attempt, now })) {
        const wiring = wiringOf(harness, /** @type {string} */ (alarm.event), host.settingsFiles(store, harness), host.readSettings);
        alarm.files = wiring.filter((entry) => entry.wired !== false).map((entry) => entry.file);
        alarm.text = driftText(alarm, wiring, store.cutovers);
        if (upsertAlarm(store, alarm)) fresh.push(alarm);
      }
    }
    const counted = countedAttempts(store, version, mode), latest = counted.at(-1), id = cannotRunId({ harness, version, mode });
    const active = activeAlarms(store).find((alarm) => alarm.id === id);
    if (latest?.outcome === 'completed') { if (active) clearAlarm(store, id, now, `attempt ${latest.id} completed`); return store; }
    if (!latest || latest.outcome === 'running') return store;
    const decision = eligibility(counted, preflight);
    const reset = `contract.mjs run --harness ${harness} --mode ${mode} --reason "<why>" --reset-attempts --authority "<who approved, when, where>"`;
    const retry = decision.exhausted ? `Attempts exhausted (${counted.length} of ${MAX_ATTEMPTS}); the carried cells stay until someone runs ${reset}.`
      : !latest.established ? `Not retried automatically: the cause is not established. A manual run needs ${reset}.`
        : decision.eligible ? 'A retry runs on the next detection pass.' : `A retry runs once the cause clears (${decision.reason}).`;
    /** @type {import('./alarms.mjs').Alarm} */
    const alarm = { id, kind: 'cannot-run', harness, version, mode, attempt: latest.id, outcome: latest.outcome, cause: latest.cause, retry,
      raised: now, lastRaised: now, cleared: null, text: '' };
    alarm.text = cannotRunText(alarm);
    if (upsertAlarm(store, alarm)) fresh.push(alarm);
    return store;
  });
  await notifyRaised(host, harness, fresh);
  return fresh;
}

/**
 * Shows each newly raised alarm of one harness as a desktop notice and logs its text, then records
 * `lastNotified` on those whose notice was delivered. An undelivered one stays unrecorded, so the next
 * pass's summary covers it.
 * @param {Host} host @param {string} harness @param {import('./alarms.mjs').Alarm[]} alarms
 */
export async function notifyRaised(host, harness, alarms) {
  const at = host.now().toISOString(), shown = new Set();
  for (const alarm of alarms) { if (host.notify(alarm)) shown.add(alarm.id); host.log(alarm.text); }
  if (!shown.size) return;
  await updateStore(storePath(harness, host.env), harness, (store) => {
    for (const alarm of activeAlarms(store)) if (shown.has(alarm.id)) alarm.lastNotified = at;
    return store;
  });
}

/**
 * What the probe left in its run directory: completed with a block of the reserved version and mode, a
 * recorded failure, the deadline, or an exit with no result.
 * @param {Awaited<ReturnType<typeof supervise>>} result @param {{runDir: string, harness: string, version: string, mode: string, deadlineMs: number}} run
 * @returns {{outcome: string, cause: string|null, established: boolean, block?: import("../../../src/types.js").ContractBlock}}
 */
export function outcomeOf(result, { runDir, harness, version, mode, deadlineMs }) {
  const left = result.survivors.length ? `; ${result.survivors.length} surviving processes were ended (survivors.json)` : '';
  if (result.deadline) return { outcome: 'deadline', cause: `the run passed its ${deadlineMs / 60000}-minute deadline and its process group was killed${left}`, established: false };
  const blockFile = join(runDir, 'block.json'), failureFile = join(runDir, 'failure.json');
  if (existsSync(blockFile)) {
    try {
      const block = parseContractBlock(harness, JSON.parse(readFileSync(blockFile, 'utf8')), 'the probe\'s contract block');
      if (block.version !== version || block.sessionMode !== mode) return { outcome: 'failed-to-run', cause: `the probe recorded ${block.version} ${block.sessionMode}, not the reserved ${version} ${mode}`, established: false };
      return { outcome: 'completed', cause: null, established: false, block };
    } catch (error) {
      return { outcome: 'failed-to-run', cause: `the probe's block.json is invalid: ${error instanceof Error ? error.message : error}`, established: false };
    }
  }
  if (existsSync(failureFile)) {
    const failure = JSON.parse(readFileSync(failureFile, 'utf8'));
    if (typeof failure.cause !== 'string' || typeof failure.established !== 'boolean') return { outcome: 'failed-to-run', cause: 'the probe\'s failure.json is malformed', established: false };
    return { outcome: 'failed-to-run', cause: `${failure.cause}${left}`, established: failure.established };
  }
  return { outcome: 'failed-to-run', cause: `the probe exited ${result.error ?? result.code ?? result.signal} without a result (see supervisor.log)${left}`, established: false };
}

/**
 * Runs one attempt for a harness version and mode: reserve (or refuse), launch under the deadline unless the
 * preflight refused, record the outcome, raise alarms. `reset` lifts the cap with recorded authority.
 * @param {Host} host
 * @param {{harness: string, version: string, mode: string, binary: string, by: string, preflight: import('./attempts.mjs').Preflight, reset?: {authority: string}|null}} options
 */
export async function runAttempt(host, { harness, version, mode, binary, by, preflight, reset = null }) {
  const file = storePath(harness, host.env), root = runsRoot(host.env), now = host.now();
  await ensurePrivateDir(root);
  for (const name of pruneRuns(root, now)) host.log(`pruned run directory ${name}`);
  const runDir = runDirOf(root, { harness, version, mode, stamp: stamp(now) });
  const reservation = await reserveAttempt({ file, harness, version, mode, by, runDir: () => runDir, preflight, processOps: host.processOps, pid: host.pid, now, reset });
  for (const { version: v, mode: m, attempt } of reservation.interrupted) {
    const ended = await endSurvivors({ runDir: attempt.runDir, pgid: null, proc: host.proc });
    host.log(`attempt ${attempt.id} (${harness} ${v} ${m}) interrupted: ${attempt.cause}${ended.length ? `; ended ${ended.length} of its processes` : ''}`);
  }
  if (!reservation.attempt) {
    await raiseAlarms(host, { harness, version, mode, preflight });
    return { launched: false, attempt: null, outcome: null, reason: reservation.reason };
  }
  const { id } = reservation.attempt;
  host.log(`attempt ${id} reserved (${reservation.reason})`);
  /** @type {ReturnType<typeof outcomeOf>} */
  let outcome;
  if (!preflight.ok) {
    outcome = { outcome: 'failed-to-run', cause: preflight.cause, established: true };
  } else {
    const result = await supervise({ argv: host.command({ harness, mode, version, binary, runDir }), env: host.childEnv(runDir), runDir, deadlineMs: host.deadlineMs, proc: host.proc });
    outcome = outcomeOf(result, { runDir, harness, version, mode, deadlineMs: host.deadlineMs });
  }
  await finishAttempt({ file, harness, version, mode, id, outcome: outcome.outcome, cause: outcome.cause, established: outcome.established, now: host.now(),
    ...(outcome.block ? { block: outcome.block } : {}) });
  host.log(`attempt ${id} ${outcome.outcome}${outcome.cause ? `: ${outcome.cause}` : ''}`);
  const raised = await raiseAlarms(host, { harness, version, mode, preflight, attempt: id, ...(outcome.block ? { block: outcome.block } : {}) });
  return { launched: preflight.ok, attempt: id, outcome: outcome.outcome, reason: reservation.reason, raised };
}
