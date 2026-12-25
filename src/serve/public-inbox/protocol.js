// @ts-check
// The versions of the public inbox protocol and the choice between them (docs/questions.md, "Public inbox protocol").
import { relayError } from '../../protocol.js';

/** @type {readonly number[]} */
export const INBOX_PROTOCOLS = Object.freeze([1]);
export const MESSAGE_SCHEMA = 1;

/** The highest of the caller's versions that this relay supports.
 * @param {unknown} protocols @returns {number} */
export function negotiate(protocols) {
  if (!Array.isArray(protocols) || protocols.length === 0 || !protocols.every((v) => Number.isSafeInteger(v) && v > 0)) {
    throw relayError('INVALID_REQUEST', 'protocols must be a non-empty array of positive safe integers');
  }
  const shared = INBOX_PROTOCOLS.filter((version) => protocols.includes(version));
  if (shared.length === 0) {
    throw Object.assign(relayError('UNSUPPORTED_PROTOCOL', `relay supports inbox protocol ${INBOX_PROTOCOLS.join(', ')}`), { supported: INBOX_PROTOCOLS });
  }
  return Math.max(...shared);
}
