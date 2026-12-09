// @ts-check
// Reduce HQ evidence into current quiet and release outcomes.
import { isDeepStrictEqual } from 'node:util';
import { owesContinuation } from '../../interaction/hold.js';

/** @typedef {import('../../types.js').HoldEntry} Hold */
/** @typedef {import('../../types.js').HoldRow} Row */
export const ASSUMPTION = 'Coverage matches by harness name, assuming modes and profiles share the tested installer and configuration path.';

/** @param {Hold} hold @param {Row} row */
export function containedBy(hold, row) {
  const root = row.root;
  const route = hold.coverage?.find((r) => r.harness === row.agentId.split(':', 1)[0]);
  if (!route?.covered || route.gaps.length || row.observation?.configuration !== route.configuration) return null;
  if (!root || row.live !== 'alive' || row.unavailable || !isDeepStrictEqual(root, row.observation?.root)) return null;
  if (isDeepStrictEqual(root, hold.exemption?.member)) return hold.exemptLive === 'alive' ? root : null;
  return hold.rows.some((r) => r.agentId === root.agentId && r.live === 'alive' && isDeepStrictEqual(r.process, root.process)) ? root : null;
}
/** @param {Hold} hold @param {Row} row */
export function rowStatus(hold, row) {
  const evidence = row.observation;
  if (row.live === 'gone') return { state: 'gone', reason: 'confirmed process death' };
  if (containedBy(hold, row)) return { state: 'contained', reason: 'HQ attested worker containment' };
  if (row.live === 'unknown') return { state: 'unverifiable', reason: 'process liveness unknown' };
  if (row.unavailable) return { state: 'unknown', reason: 'verifier unavailable' };
  const route = hold.coverage?.find((r) => r.harness === row.agentId.split(':', 1)[0]);
  if (!route?.covered || route.gaps.length) return { state: 'unverifiable', reason: 'uncovered entry' };
  if (!evidence) return { state: 'unverifiable', reason: 'no observation' };
  if (evidence.configuration !== route.configuration) return { state: 'unverifiable', reason: 'route configuration changed' };
  if (evidence.load === 'busy') return { state: 'busy', reason: evidence.refs[0] ?? 'work still running' };
  if (evidence.fenced === false) return { state: 'unfenced', reason: 'entry fence absent' };
  if (evidence.missing) return { state: 'unverifiable', reason: evidence.missing };
  if (evidence.fenced === true && evidence.load === 'drained') return { state: 'quiet', reason: null };
  return { state: 'unverifiable', reason: 'fence or drain evidence missing' };
}
/** @param {import('../../types.js').LaunchEntry} launch */
export function launchStatus(launch) {
  return launch.live === 'alive' ? { state: 'busy', reason: 'admitted launch running' } : { state: 'unverifiable', reason: 'launcher liveness unknown' };
}
// Every open launch counts in every active hold: enter admits nothing while a hold is active,
// so each open launch predates each active hold (docs/questions.md, "Quiet-host launches").
/** @param {Hold} hold @param {import('../../types.js').LaunchEntry[]} launches */
export function verdict(hold, launches) {
  if (hold.close) return 'released';
  const states = [...hold.rows.map((row) => rowStatus(hold, row).state), ...launches.map((launch) => launchStatus(launch).state)];
  if (states.includes('busy') || states.includes('unfenced')) return 'not quiet';
  if (hold.coverage === null || hold.inventoryUnavailable || states.includes('unknown')) return 'unknown';
  if (!states.length || hold.overflow || hold.gaps.length || states.includes('unverifiable')) return 'quiet except unverifiable';
  return 'all quiet';
}
/** @param {Hold} hold @param {Row} row @param {string|null} overlapping */
export function releaseOutcome(hold, row, overlapping) {
  if (!hold.close) return null;
  if (row.live === 'gone' || !owesContinuation(row)) return 'nothing owed';
  if (row.unavailable || row.live === 'unknown') return 'unknown';
  const observation = row.observation;
  if (observation?.continued === 'prior-work') return 'continued';
  if (observation?.continued === 'after-prompt') return 'continued after a human prompt';
  if (overlapping || observation?.withheld) return 'released with continuation withheld';
  if (observation?.ended && row.waits.length === 0) return row.woke ? 'wait released, then turn ended' : 'needs a prompt';
  return 'no action seen yet';
}
