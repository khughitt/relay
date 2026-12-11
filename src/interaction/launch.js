// @ts-check
// Quiet-host launch records (docs/questions.md, "Quiet-host launches"): a process a launcher
// was admitted to start, counted as load by every active hold until it ends.
import { isDeepStrictEqual } from 'node:util';
import { validateHandle } from '../handle.js';
import { relayError } from '../protocol.js';
import { holdFields, holdText, holdTime } from './hold.js';
import { isUuid } from './message.js';

/** @typedef {import('../types.js').LaunchEntry} Launch */
// log caps rows as holds do, so a flapping liveness probe cannot grow an entry.
export const LAUNCH_LIMITS = Object.freeze({ open: 32, label: 256, handle: 680, log: 16 });
const LIVE = Object.freeze(['alive', 'gone', 'unknown']);

/** @param {unknown} value */
const label = (value) => holdText(value) && Buffer.byteLength(/** @type {string} */ (value)) <= LAUNCH_LIMITS.label;
/** @param {unknown} value */
function launcher(value) {
  const handle = validateHandle(value);
  if (!isDeepStrictEqual(value, handle) || Buffer.byteLength(JSON.stringify(value)) > LAUNCH_LIMITS.handle) {
    throw relayError('INVALID_INPUT', 'invalid quiet-host launcher');
  }
  return handle;
}

/** @param {unknown} value @returns {import('../types.js').LaunchInput} */
export function launchInput(value) {
  if (!holdFields(value, 'id launcher label') || typeof value.id !== 'string' || !isUuid(value.id) || !label(value.label)) {
    throw relayError('INVALID_INPUT', 'invalid quiet-host launch');
  }
  return { id: value.id, launcher: launcher(value.launcher), label: value.label };
}
/** @param {import('../types.js').LaunchInput} input @param {number} now @returns {Launch} */
export function makeLaunch(input, now) {
  return { schema: 1, id: input.id, kind: 'launch', purpose: 'quiet-host', launcher: input.launcher, label: input.label,
    state: 'open', live: 'alive', enteredAt: now, endedAt: null, end: null, seq: null, updatedAt: now,
    log: [{ seq: null, at: now, state: 'open', cause: 'enter' }] };
}
/** @param {Launch} entry @param {number} now @param {string} cause @param {Partial<Launch>} patch @returns {Launch} */
function update(entry, now, cause, patch) {
  const state = patch.state ?? entry.state;
  return { ...entry, ...patch, state, updatedAt: now,
    log: [...entry.log.slice(1 - LAUNCH_LIMITS.log), { seq: null, at: now, state, cause }] };
}
/** @param {Launch} entry @param {number} now @param {'left'|'launcher gone'} end @returns {Launch} */
export function endLaunch(entry, now, end) {
  return update(entry, now, 'end', { state: 'ended', endedAt: now, end, ...(end === 'launcher gone' ? { live: 'gone' } : {}) });
}
/** @param {Launch} entry @param {number} now @param {'alive'|'unknown'} live @returns {Launch} */
export function markLaunchLive(entry, now, live) {
  return update(entry, now, 'live', { live });
}
/** @param {Record<string, any>} value */
export function validateLaunch(value) {
  let handle = null;
  try { handle = launcher(value.launcher); } catch { handle = null; }
  const ended = value.state === 'ended';
  if (!holdFields(value, 'schema id seq updatedAt log kind purpose launcher label state live enteredAt endedAt end')
    || !isUuid(value.id) || value.purpose !== 'quiet-host' || handle === null || !label(value.label)
    || !['open', 'ended'].includes(value.state) || !LIVE.includes(value.live) || !holdTime(value.enteredAt)
    || value.log.length > LAUNCH_LIMITS.log
    || (ended
      ? !holdTime(value.endedAt) || value.endedAt < value.enteredAt
        || !(value.end === 'left' ? value.live !== 'gone' : value.end === 'launcher gone' && value.live === 'gone')
      : value.endedAt !== null || value.end !== null || value.live === 'gone')) {
    throw relayError('INVALID_ENTRY', 'invalid quiet-host launch');
  }
}
