// @ts-check
// The detection pass the timer runs, and the alarm operations around it: re-raise outstanding alarms (clear
// recovered drift, log the rest, send the daily summary), detect installed harness versions, run each
// eligible mode once, raise alarms.
// One pass at a time: an overlapping pass finds the watch lock held and skips.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { paths } from '../../../src/bus/paths.js';
import { withLock } from '../../../src/bus/lock.js';
import { readStore, storePath, updateStore } from '../../../src/qualification/index.js';
import { activeAlarms, clearAlarm, driftId, driftText, hookTable, mergedFor, namedFiles, recoveredCheck, reminderDue, summaryNotice, upsertAlarm, wiresHarness, wiringOf } from './alarms.mjs';
import { promoteHarness } from './promote.mjs';
import { notifyRaised, runAttempt } from './attempt.mjs';
import { retryCause } from './attempts.mjs';
import { PROBED, RUNNABLE } from './host.mjs';

/**
 * @typedef {import('./attempt.mjs').Host} Host
 * @typedef {{harness: string, binary: string|null, version: string|null, error?: string}} Detected
 */

/** @param {NodeJS.ProcessEnv} env */
export const watchLockPath = (env) => join(paths(env).stateDir, 'qualification', 'watch.lock');

/**
 * Re-checks a drift alarm against freshly read hook tables (the settings files declared for its harness, the
 * cutover targets for Claude Code and Codex, and every file the alarm has named, which were declared for its
 * harness too, so an agy alarm reads agy= files alone) and the installed version: clears it when the route has
 * recovered, else adds the files now found wired to those it names and refreshes its text. An alarm naming
 * a file outside this host's home clears only on the scan, in a pass and in `recovered` alike.
 * @param {Host} host @param {import("../../../src/types.js").ContractStore} store @param {import('./alarms.mjs').Alarm} alarm @param {string|null} installed @param {string} now
 */
function recheck(host, store, alarm, installed, now) {
  const files = [...host.settingsFiles(store, alarm.harness), ...(alarm.files ?? [])];
  const wiring = wiringOf(alarm.harness, /** @type {string} */ (alarm.event), files, host.readSettings);
  const shared = namedFiles(alarm, wiring.filter((entry) => entry.wired !== false).map((entry) => entry.file)).filter((file) => host.outsideHome(file));
  const own = installed === null ? null : driftId({ harness: alarm.harness, version: installed, mode: alarm.mode, event: /** @type {string} */ (alarm.event),
    role: /** @type {string} */ (alarm.role), check: /** @type {string} */ (alarm.check) });
  const carried = own !== null && own !== alarm.id && activeAlarms(store).some((entry) => entry.id === own);
  const check = recoveredCheck({ alarm, wiring, installed, merged: mergedFor(alarm.harness, host.committed(alarm.harness), store), platform: host.platform, shared, carried });
  if (check.recovered) { clearAlarm(store, alarm.id, now, check.reason); return check; }
  alarm.files = namedFiles(alarm, wiring.filter((entry) => entry.wired !== false).map((entry) => entry.file));
  alarm.text = driftText(alarm, wiring, store.cutovers);
  return check;
}

/**
 * Step 1 of a pass: each drift alarm is re-checked and cleared when its route has recovered; every alarm
 * still active is logged with its full text, except one raised since the pass `started`, which was logged
 * when it was raised. A desktop notice was sent for each alarm when it was raised, so
 * outstanding ones are not re-sent one by one: when any of them has gone a day (`REMIND_MS`) without a notice,
 * or has never had one, a single summary notice stands for all of them, and each records it. Returns the
 * alarms re-raised, those cleared and the summary delivered (null when none was due or it was not delivered;
 * an undelivered summary is recorded on no alarm, so the next pass sends it again).
 * @param {Host} host @param {Detected[]} detected @param {Date} started
 */
export async function reraiseAlarms(host, detected, started) {
  /** @type {import('./alarms.mjs').Alarm[]} */
  const raised = [], cleared = [];
  const now = host.now(), at = now.toISOString(), held = [];
  for (const harness of Object.keys(PROBED)) {
    const file = storePath(harness, host.env);
    if (!activeAlarms(await readStore(file, harness)).length) continue;
    const installed = detected.find((entry) => entry.harness === harness)?.version ?? null;
    held.push(harness);
    await updateStore(file, harness, (store) => {
      for (const alarm of activeAlarms(store)) {
        if (alarm.kind === 'drift' && recheck(host, store, alarm, installed, at).recovered) { cleared.push(alarm); continue; }
        alarm.lastRaised = at;
        raised.push(alarm);
      }
      return store;
    });
  }
  for (const alarm of cleared) host.log(`cleared ${alarm.id}: ${alarm.cleared?.reason}`);
  for (const alarm of raised) if (Date.parse(alarm.raised) < started.getTime()) host.log(alarm.text);
  if (!raised.some((alarm) => reminderDue(alarm, now))) return { raised, cleared, summary: null };
  const summary = summaryNotice(raised);
  host.log(summary.text);
  if (!host.notify(summary)) return { raised, cleared, summary: null };
  const ids = new Set(raised.map((alarm) => alarm.id));
  for (const harness of held) {
    await updateStore(storePath(harness, host.env), harness, (store) => {
      for (const alarm of activeAlarms(store)) if (ids.has(alarm.id)) alarm.lastNotified = at;
      return store;
    });
  }
  return { raised, cleared, summary };
}

/**
 * A harness whose version cannot be read cannot be probed: one cannot-run alarm per harness, cleared once
 * its version reads again.
 * @param {Host} host @param {Detected} found
 */
async function versionAlarm(host, found) {
  const file = storePath(found.harness, host.env), id = `cannot-run-${found.harness}-version`, now = host.now().toISOString();
  /** @type {import('./alarms.mjs').Alarm|null} */
  let fresh = null;
  await updateStore(file, found.harness, (store) => {
    const active = activeAlarms(store).find((alarm) => alarm.id === id);
    if (found.version !== null) { if (active) clearAlarm(store, id, now, `the version reads again (${found.version})`); return store; }
    /** @type {import('./alarms.mjs').Alarm} */
    const alarm = { id, kind: 'cannot-run', harness: found.harness, version: 'unknown', mode: 'any', attempt: 'none', outcome: 'failed-to-run', cause: found.error ?? 'no version',
      retry: 'Detection reads it again on every pass.', raised: now, lastRaised: now, cleared: null,
      text: `relay contract probe cannot run: ${found.harness} at ${found.binary}: its version cannot be read: ${found.error}` };
    if (upsertAlarm(store, alarm)) fresh = alarm;
    return store;
  });
  if (fresh) await notifyRaised(host, found.harness, [fresh]);
}

/**
 * What this host holds for a harness that makes its absence from PATH matter: probe observations or
 * cutovers in its store, or a declared settings file whose hook table wires a relay hook for it. The
 * committed record is the same on every host, so it never counts. Empty when the host holds none. A
 * settings file that cannot be read counts as wiring, as it does for drift recovery.
 * @param {Host} host @param {import("../../../src/types.js").ContractStore} store @param {string} harness
 */
function inUse(host, store, harness) {
  const wired = host.settingsFiles(store, harness).filter((file) => {
    if (!existsSync(file)) return false;
    try { const table = hookTable(host.readSettings(file), harness); return wiresHarness(table.hooks, harness, table.format); } catch { return true; }
  });
  return [store.observations.length ? `${store.observations.length} contract observations in the host store` : null,
    store.cutovers.length ? `${store.cutovers.length} recorded cutovers` : null,
    wired.length ? `${wired.length} declared settings file wiring relay hooks (${wired.join(', ')})` : null].filter((/** @type {string|null} */ item) => item !== null);
}

/**
 * A harness not on PATH cannot be probed. When the host has evidence or cutovers for it, carried cells keep
 * admitting with nothing to replace them, so one cannot-run alarm per harness is raised (and stays active), cleared
 * once the binary is on PATH again. A harness the host holds nothing for is skipped silently, and no store is
 * written for it.
 * @param {Host} host @param {Detected} found
 */
async function missingAlarm(host, found) {
  const file = storePath(found.harness, host.env), id = `cannot-run-${found.harness}-missing`, now = host.now().toISOString();
  const store = await readStore(file, found.harness);
  const active = activeAlarms(store).some((alarm) => alarm.id === id);
  if (found.binary !== null) {
    if (active) await updateStore(file, found.harness, (next) => { clearAlarm(next, id, now, `${found.harness} is on PATH again (${found.binary})`); return next; });
    return;
  }
  const held = inUse(host, store, found.harness);
  if (!held.length) return;
  /** @type {import('./alarms.mjs').Alarm} */
  const alarm = { id, kind: 'cannot-run', harness: found.harness, version: 'unknown', mode: 'any', attempt: 'none', outcome: 'failed-to-run', cause: found.error ?? 'not on PATH',
    retry: 'Detection looks for it again on every pass.', raised: now, lastRaised: now, cleared: null,
    text: `relay contract probe cannot run: ${found.harness}: ${found.error}, but this host has ${held.join(', ')}. Install keeps admitting on carried cells that no probe `
      + 'replaces until the binary is found; check the PATH the detection pass runs with (the timer\'s @PATH@).' };
  /** @type {import('./alarms.mjs').Alarm|null} */
  let fresh = null;
  await updateStore(file, found.harness, (next) => { if (upsertAlarm(next, alarm)) fresh = alarm; return next; });
  if (fresh) await notifyRaised(host, found.harness, [fresh]);
}

/** A cannot-run alarm for a version the harness has moved on from no longer applies. @param {Host} host @param {Detected} found */
async function clearOtherVersions(host, found) {
  const file = storePath(found.harness, host.env), now = host.now().toISOString();
  if (!activeAlarms(await readStore(file, found.harness)).some((alarm) => alarm.kind === 'cannot-run' && alarm.version !== found.version && alarm.version !== 'unknown')) return;
  await updateStore(file, found.harness, (store) => {
    for (const alarm of activeAlarms(store)) {
      if (alarm.kind === 'cannot-run' && alarm.version !== found.version && alarm.version !== 'unknown') clearAlarm(store, alarm.id, now, `${found.harness} is now at ${found.version}`);
    }
    return store;
  });
}

/**
 * One detection pass, every step on every pass: promotion of each harness the host promotes, then alarms,
 * then detection, then each eligible mode of each detected harness reserved and run one at a time, with
 * alarms raised after each and a completed attempt promoted. Skips (returning
 * `skipped`) when another pass holds the watch lock.
 * The preflight is given the established cause a retry must find gone (null for a first attempt), so it
 * rechecks that cause as well as every prerequisite.
 * @param {Host} host @param {{detect: () => Detected[], preflight: (run: {harness: string, mode: string, binary: string, cause: string|null}) => import('./attempts.mjs').Preflight}} steps
 */
export async function watchPass(host, { detect, preflight }) {
  try {
    const started = host.now();
    const { value } = await withLock(watchLockPath(host.env), async () => {
      // Promotion first, so a promotion that succeeds now clears its alarm before alarms are re-raised.
      for (const [harness, target] of Object.entries(host.promoteTo)) await promoteHarness(host, { harness, target });
      const detected = detect();
      const alarms = await reraiseAlarms(host, detected, started);
      const runs = [];
      for (const found of detected) {
        await missingAlarm(host, found);
        if (found.binary === null) continue;
        await versionAlarm(host, found);
        if (found.version === null) continue;
        await clearOtherVersions(host, found);
        for (const mode of PROBED[/** @type {keyof typeof PROBED} */ (found.harness)].modes) {
          const cause = retryCause(await readStore(storePath(found.harness, host.env), found.harness), found.version, mode);
          const binary = /** @type {string} */ (found.binary);
          const result = await runAttempt(host, { harness: found.harness, version: found.version, mode, binary, by: 'watch',
            preflight: preflight({ harness: found.harness, mode, binary, cause }) });
          if (!result.launched && result.attempt === null) host.log(`${found.harness} ${found.version} ${mode}: no run (${result.reason})`);
          const target = host.promoteTo[found.harness];
          if (result.outcome === 'completed' && target) await promoteHarness(host, { harness: found.harness, target });
          runs.push({ harness: found.harness, version: found.version, mode, ...result });
        }
      }
      return { skipped: null, detected, alarms, runs };
    }, { deadline: performance.now() + 250 });
    return value;
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'LOCK_TIMEOUT') return { skipped: 'another detection pass holds the watch lock', detected: [], alarms: { raised: [], cleared: [], summary: null }, runs: [] };
    throw error;
  }
}

/**
 * `recovered --alarm ID`: finds the alarm in the store of every harness the probe runs (PROBED) or a manual run
 * takes (RUNNABLE), rereads the declared settings files, the cutover targets and the files the drift alarm names,
 * and clears it only when the alarm has named a file and no relay hook carrying the route key remains in any of
 * them, or the installed version now has the check observed (never for an alarm naming a file outside this host's
 * home). `detect` gives the installed versions: a run-only harness's binary resolves through RUNNABLE, never PATH.
 * @param {Host} host @param {{id: string, detect: () => Detected[]}} options @returns {Promise<{recovered: boolean, reason: string}>}
 */
export async function recoverAlarm(host, { id, detect }) {
  for (const harness of [...Object.keys(PROBED), ...Object.keys(RUNNABLE)]) {
    const file = storePath(harness, host.env);
    const alarm = activeAlarms(await readStore(file, harness)).find((entry) => entry.id === id);
    if (!alarm) continue;
    if (alarm.kind === 'promote-failed') return { recovered: false, reason: `${id} is a promote-failed alarm: it clears on the next successful promotion (a watch pass, or contract.mjs promote), not by recovered` };
    if (alarm.kind !== 'drift') return { recovered: false, reason: `${id} is a cannot-run alarm: it clears when its mode completes an attempt at that version, not by recovered` };
    const installed = detect().find((entry) => entry.harness === harness)?.version ?? null;
    /** @type {{recovered: boolean, reason: string}} */
    let check = { recovered: false, reason: '' };
    await updateStore(file, harness, (store) => {
      const current = activeAlarms(store).find((entry) => entry.id === id);
      if (!current) throw new Error(`alarm ${id} was cleared meanwhile`);
      check = recheck(host, store, current, installed, host.now().toISOString());
      return store;
    });
    return check;
  }
  return { recovered: false, reason: `no active alarm ${id}` };
}
