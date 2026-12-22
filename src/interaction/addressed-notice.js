// @ts-check
// The addressed notice entry: one advisory warning from a bound sender session to one bound recipient session,
// with at most one mid-turn push and one turn-end fallback presentation (records relay/docs/specs/addressed-session-notices.md).
// Transitions are pure; order is the service's log rows and sequence, never the envelope's createdAt.
import { isDeepStrictEqual } from 'node:util';
import { validateMember } from '../identity/addressed.js';
import { relayError } from '../protocol.js';
import { checkAddressedNotice, validateMessage } from './message.js';
import { annotate, keep, move, refuse } from './transition.js';

/** @typedef {import('../types.js').AddressedNoticeEntry} Entry */
/** @typedef {import('../types.js').Result<Entry>} Result */
/** @typedef {'push'|'fallback'} Slot */
export const NOTICE_STATES = Object.freeze(/** @type {const} */ (['pending', 'received', 'withdrawn', 'expired']));
export const NOTICE_WITHDRAWAL_REASONS = Object.freeze(/** @type {const} */ (['sender', 'user']));
// A sender binding found gone or replaced never comes back: the exact process handle cannot be substituted.
export const SENDER_LOST = Object.freeze(/** @type {const} */ (['gone', 'replaced']));
// Each slot serves exactly one boundary, so a mid-turn route can never spend the turn-end fallback.
export const NOTICE_SLOTS = Object.freeze(/** @type {const} */ ({ push: 'mid-turn', fallback: 'turn-end' }));
const ROUTE_BYTES = 256;
/** @type {Record<string, string>} */
const CLOSED = { received: 'RECEIVED', withdrawn: 'WITHDRAWN', expired: 'EXPIRED' };

/** @param {unknown} value @param {string} names @returns {value is Record<string, any>} */
const fields = (value, names) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && isDeepStrictEqual(Object.keys(value).sort(), names.split(' ').sort());
/** @param {unknown} value @returns {value is string} */
const routeName = (value) => typeof value === 'string' && value !== '' && !/\p{Cc}/u.test(value) && Buffer.byteLength(value) <= ROUTE_BYTES;

/** @param {import('../types.js').NoticeMessage} message @param {import('../types.js').PeerMember} sender @param {import('../types.js').PeerMember} recipient @param {number} now @returns {Entry} */
export function createAddressedNotice(message, sender, recipient, now) {
  const notice = checkAddressedNotice(message, sender.agentId, recipient.agentId);
  return { schema: 1, id: notice.id, kind: 'addressed-notice', notice, state: 'pending',
    route: { sender: validateMember(sender), recipient: validateMember(recipient), push: null, fallback: null, receivedAt: null, senderLost: null },
    withdrawal: null, seq: null, updatedAt: now, log: [{ seq: null, at: now, state: 'pending', cause: 'notice' }] };
}

/** @param {import('../types.js').Entry|null|undefined} entry @returns {entry is Entry} */
export const isAddressedNotice = (entry) => entry?.kind === 'addressed-notice';
/** @param {Entry} entry */
export const noticeTerminal = (entry) => entry.state !== 'pending';
/** @param {Entry} entry */
export const noticeDeadline = (entry) => entry.state === 'pending' ? entry.notice.body.expiresAt : null;

/** Expiry runs inside the same write, before any other action. @param {Entry} entry @param {number} now @returns {Result} */
export const applyNoticeClock = (entry, now) => entry.state === 'pending' && now >= entry.notice.body.expiresAt
  ? move(entry, now, 'expired', 'expiry') : keep(entry);
/** A refusal that still carries an expiry this write applied, for the store to persist. @param {Result} clock @returns {Result} */
const closed = (clock) => ({ ...clock, error: { code: CLOSED[clock.entry.state] } });

/** @param {unknown} slot @param {unknown} binding @returns {{boundary: string, route: string}} */
function reservation(slot, binding) {
  if (slot !== 'push' && slot !== 'fallback') throw relayError('INVALID_INPUT', 'a notice slot is push or fallback');
  if (!fields(binding, 'boundary route') || binding.boundary !== NOTICE_SLOTS[slot] || !routeName(binding.route)) {
    throw relayError('INVALID_INPUT', `the ${slot} slot takes the ${NOTICE_SLOTS[slot]} boundary and a route name`);
  }
  return { boundary: binding.boundary, route: binding.route };
}

/** Whether a slot can still be reserved on a pending notice. The turn-end fallback is the last presentation: once it is
 * spent the push slot is closed too, so the recipient's next tool call, often the read itself, never repeats the pointer.
 * @param {Entry} entry @param {Slot} slot */
export const slotOpen = (entry, slot) => entry.route[slot] === null && entry.route.fallback === null;

/** Reserve one presentation slot; a used slot is never reset.
 * @param {Entry} entry @param {Slot} slot @param {{boundary: string, route: string}} binding @param {number} now @returns {Result} */
export function applyNoticeSlot(entry, slot, binding, now) {
  const wanted = reservation(slot, binding);
  const clock = applyNoticeClock(entry, now);
  if (clock.entry.state !== 'pending') return closed(clock);
  if (!slotOpen(entry, slot)) return refuse(entry, 'SLOT_USED');
  if (entry.route.senderLost !== null) return refuse(entry, 'SENDER_LOST');
  return annotate(entry, now, `slot:${slot}`, { route: { ...entry.route, [slot]: { ...wanted, at: now } } });
}

/** Record that the sender's exact binding is gone or replaced, so no fresh presentation is offered (spec, "State and
 * concurrency"). The notice stays pending: the recipient can still read and receive it, and the sender or local
 * recovery can still withdraw it. The first mark stands. @param {Entry} entry @param {string} status @param {number} now @returns {Result} */
export function applyNoticeSenderLost(entry, status, now) {
  const lost = SENDER_LOST.find((value) => value === status);
  if (lost === undefined) throw relayError('INVALID_INPUT', 'a lost sender is gone or replaced');
  const clock = applyNoticeClock(entry, now);
  if (clock.entry.state !== 'pending') return closed(clock);
  if (entry.route.senderLost !== null) return keep(entry);
  return annotate(entry, now, `sender:${status}`, { route: { ...entry.route, senderLost: { status: lost, at: now } } });
}

/** The recipient's explicit acknowledgement; identical replay returns the first. @param {Entry} entry @param {number} now @returns {Result} */
export function applyNoticeReceipt(entry, now) {
  const clock = applyNoticeClock(entry, now);
  if (clock.entry.state === 'received') return clock;
  if (clock.entry.state !== 'pending') return closed(clock);
  return move(entry, now, 'received', 'receipt', { route: { ...entry.route, receivedAt: now } });
}

/** Withdraw an outstanding notice; a repeated withdrawal keeps the first outcome.
 * @param {Entry} entry @param {string} reason @param {number} now @returns {Result} */
export function applyNoticeWithdraw(entry, reason, now) {
  if (reason !== 'sender' && reason !== 'user') throw relayError('INVALID_INPUT', 'a notice withdrawal reason is sender or user');
  const clock = applyNoticeClock(entry, now);
  if (clock.entry.state === 'withdrawn') return clock;
  if (clock.entry.state !== 'pending') return closed(clock);
  return move(entry, now, 'withdrawn', `withdrawal:${reason}`, { withdrawal: { reason } });
}

/** @type {(message: string) => never} */
const fail = (message) => { throw relayError('INVALID_ENTRY', message); };

/** @param {Record<string, any>} v */
function validateLog(v) {
  const [created, ...rows] = /** @type {import('../types.js').LogRow[]} */ (v.log);
  const expiresAt = v.notice.body.expiresAt;
  if (created.cause !== 'notice' || created.state !== 'pending') fail('invalid notice creation');
  /** @type {Record<Slot, import('../types.js').LogRow|null>} */
  const slots = { push: null, fallback: null };
  /** @type {number|null} */ let receipt = null;
  /** @type {string|null} */ let withdrawal = null;
  /** @type {import('../types.js').LogRow|null} */ let lost = null;
  let state = created.state, seq = /** @type {number} */ (created.seq);
  for (const row of rows) {
    if (state !== 'pending') fail('a closed notice takes no further transition');
    if (row.at < created.at || /** @type {number} */ (row.seq) < seq) fail('notice transition before creation or out of sequence');
    const slot = row.cause.startsWith('slot:') ? row.cause.slice('slot:'.length) : null;
    const reason = row.cause.startsWith('withdrawal:') ? row.cause.slice('withdrawal:'.length) : null;
    const sender = row.cause.startsWith('sender:') ? row.cause.slice('sender:'.length) : null;
    if (slot === 'push' || slot === 'fallback') {
      if (slots[slot] !== null) fail(`the ${slot} slot is reserved twice`);
      if (lost !== null) fail('a notice slot after its sender was lost');
      if (row.state !== 'pending' || row.at >= expiresAt) fail('invalid notice slot');
      slots[slot] = row;
    } else if (sender !== null) {
      if (lost !== null || row.state !== 'pending' || row.at >= expiresAt || !SENDER_LOST.some((s) => s === sender)) fail('invalid sender-lost mark');
      lost = row;
    } else if (row.cause === 'receipt') {
      if (row.state !== 'received' || row.at >= expiresAt) fail('invalid notice receipt');
      receipt = row.at;
    } else if (reason !== null) {
      if (row.state !== 'withdrawn' || row.at >= expiresAt || !NOTICE_WITHDRAWAL_REASONS.some((r) => r === reason)) fail('invalid notice withdrawal');
      withdrawal = reason;
    } else if (row.cause !== 'expiry' || row.state !== 'expired' || row.at < expiresAt) fail('invalid notice transition');
    state = row.state;
    seq = /** @type {number} */ (row.seq);
  }
  if (state !== v.state) fail('notice state does not match its log');
  for (const slot of /** @type {Slot[]} */ (['push', 'fallback'])) {
    const row = slots[slot], saved = v.route[slot];
    if (row === null ? saved !== null : !fields(saved, 'boundary route at') || saved.boundary !== NOTICE_SLOTS[slot]
      || !routeName(saved.route) || saved.at !== row.at) fail(`the ${slot} slot lacks evidence`);
  }
  if (v.route.receivedAt !== receipt) fail('notice receipt lacks evidence');
  if (lost === null ? v.route.senderLost !== null : !fields(v.route.senderLost, 'status at')
    || v.route.senderLost.status !== lost.cause.slice('sender:'.length) || v.route.senderLost.at !== lost.at) fail('sender-lost mark lacks evidence');
  if (withdrawal === null ? v.withdrawal !== null : !fields(v.withdrawal, 'reason') || v.withdrawal.reason !== withdrawal) fail('notice withdrawal lacks evidence');
}

/** Validate a framed entry (lifecycle's validateEntry checks the frame first). @param {Record<string, any>} v */
export function validateAddressedNotice(v) {
  try {
    if (!fields(v, 'schema id kind notice state route withdrawal seq updatedAt log') || v.kind !== 'addressed-notice'
      || !NOTICE_STATES.some((state) => state === v.state) || !Array.isArray(v.log) || v.log.length === 0) fail('invalid addressed notice entry');
    if (!isDeepStrictEqual(validateMessage(v.notice), v.notice) || v.notice.id !== v.id) fail('invalid addressed notice message');
    if (!fields(v.route, 'sender recipient push fallback receivedAt senderLost')
      || !isDeepStrictEqual(validateMember(v.route.sender), v.route.sender)
      || !isDeepStrictEqual(validateMember(v.route.recipient), v.route.recipient)) fail('invalid addressed notice binding');
    checkAddressedNotice(v.notice, v.route.sender.agentId, v.route.recipient.agentId);
    validateLog(v);
    return /** @type {Entry & {seq: number}} */ (v);
  } catch (caught) {
    const error = /** @type {import('../types.js').Failure} */ (caught);
    if (error.code === 'INVALID_ENTRY') throw error;
    return fail(error.message);
  }
}
