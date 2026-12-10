// @ts-check
// Promotion (design revision 9): the declared probing host copies its contract store's observations into
// the shared observations file other hosts admit on. A failed promotion raises one alarm per harness that
// stays active until a promotion succeeds; promotion never edits the store's observations.
import { promoteObservations, readStore, storePath, updateStore } from '../../../src/qualification/index.js';
import { activeAlarms, clearAlarm, upsertAlarm } from './alarms.mjs';

/** @param {string} harness */
export const promoteAlarmId = (harness) => `promote-failed-${harness}`;

/**
 * Promotes every observation in the harness's store that the target lacks. On success it clears the
 * harness's promote-failed alarm; on a refusal or an I/O error it raises (or refreshes) that alarm,
 * notifying only when it is new (a watch pass's re-raise step covers it in the daily summary after that).
 * @param {import('./attempt.mjs').Host} host @param {{harness: string, target: string}} options
 * @returns {Promise<{promoted: true, added: number, total: number}|{promoted: false, cause: string}>}
 */
export async function promoteHarness(host, { harness, target }) {
  const file = storePath(harness, host.env), id = promoteAlarmId(harness);
  /** @type {{promoted: true, added: number, total: number}|{promoted: false, cause: string}} */
  let result;
  try {
    const { observations } = await readStore(file, harness);
    const counts = await promoteObservations({ target, harness, platform: host.platform, host: host.hostname, observations, lock: `${file}.promote.lock` });
    result = { promoted: true, ...counts };
  } catch (error) {
    const code = /** @type {any} */ (error)?.code;
    result = { promoted: false, cause: `${code ? `${code}: ` : ''}${error instanceof Error ? error.message : String(error)}` };
  }
  const now = host.now().toISOString();
  if (result.promoted) {
    const { added, total } = result;
    if (added) host.log(`promoted ${added} ${harness} observation${added === 1 ? '' : 's'} to ${target} (${total} there)`);
    if (activeAlarms(await readStore(file, harness)).some((alarm) => alarm.id === id)) {
      await updateStore(file, harness, (store) => {
        if (activeAlarms(store).some((alarm) => alarm.id === id)) clearAlarm(store, id, now, `promoted to ${target} (${total} observations there)`);
        return store;
      });
      host.log(`cleared ${id}: promoted to ${target}`);
    }
    return result;
  }
  /** @type {import('./alarms.mjs').Alarm} */
  const alarm = { id, kind: 'promote-failed', harness, version: 'any', mode: 'any', attempt: 'none', outcome: 'promote-failed', cause: result.cause,
    retry: 'Every detection pass promotes again; the alarm clears on the next successful promotion.', raised: now, lastRaised: now, cleared: null,
    text: `relay contract probe cannot promote ${harness} observations to ${target}: ${result.cause}. Other hosts admit on that file, so until a promotion succeeds `
      + 'they keep waiting for what this host observed. Check the writer declaration (probing-hosts.json beside the file) and the file\'s directory.' };
  let fresh = false;
  await updateStore(file, harness, (store) => {
    fresh = upsertAlarm(store, alarm);
    if (fresh) alarm.lastNotified = now;
    return store;
  });
  if (fresh) { host.notify(alarm); host.log(alarm.text); }
  return result;
}
