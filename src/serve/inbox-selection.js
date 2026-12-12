// @ts-check
import * as L from '../interaction/lifecycle.js';
import { NOTICE_STATES } from '../interaction/addressed-notice.js';
import { relayError } from '../protocol.js';
// A cursor or state filter a client sends is refused when invalid, never widened to everything.
const ENTRY_STATES = Object.freeze([...new Set([...L.QUESTION_STATES, ...NOTICE_STATES, 'active', 'expired'])]);
/** @param {number} v */
export const isCursor = (v) => Number.isSafeInteger(v) && v >= 0;
/** @param {{since?: number, states?: string[]}} selection */
export function checkSelection({ since, states }) {
  if (since !== undefined && !isCursor(since)) throw relayError('INVALID_INPUT', 'since must be a nonnegative sequence');
  if (states !== undefined && !(Array.isArray(states) && states.every((state) => ENTRY_STATES.includes(state)))) {
    throw relayError('INVALID_INPUT', `states must be an array of entry states (${ENTRY_STATES.join(', ')})`);
  }
}
