import test from 'node:test';
import assert from 'node:assert/strict';
import * as N from '../../src/interaction/addressed-notice.js';
import { checkAddressedNotice } from '../../src/interaction/message.js';
import { addressedNotice, addressedQuestion, NOW } from '../fixtures/interaction.js';

const T = NOW + 5000;
const step = (r) => { assert.equal(r.error, null, JSON.stringify(r.error)); assert.equal(r.changed, true); return r.entry; };
const refused = (r, code) => { assert.equal(r.changed, false); assert.equal(r.error?.code, code); return r; };
const fresh = (patch) => { const { n, sender, recipient } = addressedNotice(patch); return { n, sender, recipient, e: N.createAddressedNotice(n, sender, recipient, NOW) }; };
// The store stamps every new log row with the write's sequence number; one write per row here.
const stamped = (entry) => ({ ...entry, seq: entry.log.length, log: entry.log.map((l, i) => ({ ...l, seq: i + 1 })) });
const reload = (entry) => N.validateAddressedNotice(JSON.parse(JSON.stringify(stamped(entry))));
const invalid = (entry) => assert.throws(() => N.validateAddressedNotice(stamped(entry)), { code: 'INVALID_ENTRY' });
const PUSH = { boundary: 'mid-turn', route: 'claude-code:PreToolUse' };
const FALLBACK = { boundary: 'turn-end', route: 'claude-code:Stop' };

test('a new notice is pending with both slots unused and one creation row', () => {
  const { n, sender, recipient, e } = fresh();
  assert.equal(N.isAddressedNotice(e), true);
  assert.equal(N.isAddressedNotice({ ...e, kind: 'notice' }), false);
  assert.deepEqual({ kind: e.kind, id: e.id, state: e.state, notice: e.notice, withdrawal: e.withdrawal }, { kind: 'addressed-notice', id: n.id, state: 'pending', notice: n, withdrawal: null });
  assert.deepEqual(e.route, { sender, recipient, push: null, fallback: null, receivedAt: null, senderLost: null });
  assert.deepEqual(e.log, [{ seq: null, at: NOW, state: 'pending', cause: 'notice' }]);
  assert.deepEqual(reload(e), stamped(e));
});

test('receipt finishes the notice once, and replay is stable', () => {
  const { e } = fresh();
  const received = step(N.applyNoticeReceipt(e, T));
  assert.equal(received.state, 'received');
  assert.equal(received.route.receivedAt, T);
  assert.deepEqual(received.log.at(-1), { seq: null, at: T, state: 'received', cause: 'receipt' });
  const replay = N.applyNoticeReceipt(received, T + 1);
  assert.deepEqual([replay.changed, replay.error, replay.entry], [false, null, received]);
  assert.deepEqual(reload(received), stamped(received));
});

test('withdrawal records its reason, and a repeated withdrawal keeps the first outcome', () => {
  const { e } = fresh();
  const withdrawn = step(N.applyNoticeWithdraw(e, 'sender', T));
  assert.deepEqual([withdrawn.state, withdrawn.withdrawal], ['withdrawn', { reason: 'sender' }]);
  assert.equal(withdrawn.log.at(-1).cause, 'withdrawal:sender');
  for (const reason of ['sender', 'user']) {
    const again = N.applyNoticeWithdraw(withdrawn, reason, T + 1);
    assert.deepEqual([again.changed, again.error, again.entry], [false, null, withdrawn]);
  }
  assert.deepEqual(step(N.applyNoticeWithdraw(e, 'user', T)).withdrawal, { reason: 'user' });
  assert.throws(() => N.applyNoticeWithdraw(e, 'asker', T), { code: 'INVALID_INPUT' });
  assert.deepEqual(reload(withdrawn), stamped(withdrawn));
});

test('the first terminal write wins', () => {
  const { e } = fresh();
  const received = step(N.applyNoticeReceipt(e, T));
  refused(N.applyNoticeWithdraw(received, 'sender', T + 1), 'RECEIVED');
  const withdrawn = step(N.applyNoticeWithdraw(e, 'user', T));
  refused(N.applyNoticeReceipt(withdrawn, T + 1), 'WITHDRAWN');
  for (const closed of [received, withdrawn]) {
    refused(N.applyNoticeSlot(closed, 'push', PUSH, T + 1), closed.state === 'received' ? 'RECEIVED' : 'WITHDRAWN');
    assert.equal(N.applyNoticeClock(closed, closed.notice.body.expiresAt + 1).changed, false);
  }
});

test('expiry is evaluated before any receipt, slot or withdrawal', () => {
  const { n, e } = fresh();
  const at = n.body.expiresAt;
  assert.equal(N.applyNoticeClock(e, at - 1).changed, false);
  const expired = step(N.applyNoticeClock(e, at));
  assert.deepEqual([expired.state, expired.log.at(-1)], ['expired', { seq: null, at, state: 'expired', cause: 'expiry' }]);
  for (const late of [N.applyNoticeReceipt(e, at), N.applyNoticeSlot(e, 'fallback', FALLBACK, at + 5), N.applyNoticeWithdraw(e, 'sender', at)]) {
    // The expiry is a durable change even though the requested action is refused.
    assert.equal(late.changed, true);
    assert.equal(late.error?.code, 'EXPIRED');
    assert.equal(late.entry.state, 'expired');
    assert.equal(late.entry.route.receivedAt, null);
    assert.deepEqual([late.entry.route.push, late.entry.route.fallback, late.entry.withdrawal], [null, null, null]);
    assert.deepEqual(reload(late.entry), stamped(late.entry));
  }
  refused(N.applyNoticeReceipt(expired, at + 1), 'EXPIRED');
  refused(N.applyNoticeWithdraw(expired, 'sender', at + 1), 'EXPIRED');
  assert.equal(N.applyNoticeClock(expired, at + 1).changed, false);
});

test('one reservation per slot across replay and restart', () => {
  const { e } = fresh();
  const pushed = step(N.applyNoticeSlot(e, 'push', PUSH, T));
  assert.deepEqual(pushed.route.push, { ...PUSH, at: T });
  assert.deepEqual(pushed.log.at(-1), { seq: null, at: T, state: 'pending', cause: 'slot:push' });
  refused(N.applyNoticeSlot(pushed, 'push', PUSH, T + 1), 'SLOT_USED');
  // A restart reloads the persisted entry; the reloaded copy still refuses the used slot.
  const restarted = reload(pushed);
  refused(N.applyNoticeSlot(restarted, 'push', { ...PUSH, route: 'codex:PreToolUse' }, T + 2), 'SLOT_USED');
  const both = step(N.applyNoticeSlot(restarted, 'fallback', FALLBACK, T + 3));
  assert.deepEqual([both.route.push, both.route.fallback], [{ ...PUSH, at: T }, { ...FALLBACK, at: T + 3 }]);
  const again = reload(both);
  refused(N.applyNoticeSlot(again, 'push', PUSH, T + 4), 'SLOT_USED');
  refused(N.applyNoticeSlot(again, 'fallback', FALLBACK, T + 4), 'SLOT_USED');
  // A receipt suppresses both slots: an unused one can no longer be reserved.
  refused(N.applyNoticeSlot(step(N.applyNoticeReceipt(e, T)), 'fallback', FALLBACK, T + 1), 'RECEIVED');
  // A reservation names its own boundary and a route.
  for (const [slot, binding] of [['push', FALLBACK], ['fallback', PUSH], ['other', PUSH], ['push', { ...PUSH, route: '' }],
    ['push', { ...PUSH, route: 'a\nb' }], ['push', { ...PUSH, route: 'x'.repeat(257) }], ['push', { ...PUSH, extra: 1 }]]) {
    assert.throws(() => N.applyNoticeSlot(e, slot, binding, T), { code: 'INVALID_INPUT' }, `${slot} ${JSON.stringify(binding)}`);
  }
});

test('a spent fallback closes the push slot; an entry stored with both in that order still loads', () => {
  const { e } = fresh();
  const shown = step(N.applyNoticeSlot(e, 'fallback', FALLBACK, T));
  refused(N.applyNoticeSlot(shown, 'push', PUSH, T + 1), 'SLOT_USED');
  assert.deepEqual([N.slotOpen(e, 'push'), N.slotOpen(e, 'fallback'), N.slotOpen(shown, 'push'), N.slotOpen(shown, 'fallback')], [true, true, false, false]);
  const pushed = step(N.applyNoticeSlot(e, 'push', PUSH, T));
  assert.deepEqual([N.slotOpen(pushed, 'push'), N.slotOpen(pushed, 'fallback')], [false, true]);
  // Relay up to v0.15.0 could reserve the push slot after the fallback, and such entries are on disk.
  const older = { ...shown, route: { ...shown.route, push: { ...PUSH, at: T + 1 } },
    log: [...shown.log, { seq: null, at: T + 1, state: 'pending', cause: 'slot:push' }] };
  assert.deepEqual(reload(older), stamped(older));
});

test('a lost sender is marked once, keeps the notice pending and readable, and closes both slots', () => {
  const { e } = fresh();
  const pushed = step(N.applyNoticeSlot(e, 'push', PUSH, T));
  const lost = step(N.applyNoticeSenderLost(pushed, 'replaced', T + 1));
  assert.deepEqual([lost.state, lost.route.senderLost, lost.log.at(-1)],
    ['pending', { status: 'replaced', at: T + 1 }, { seq: null, at: T + 1, state: 'pending', cause: 'sender:replaced' }]);
  assert.deepEqual(reload(lost), stamped(lost));
  // A gone or replaced binding never comes back, so the first mark stands.
  const again = N.applyNoticeSenderLost(lost, 'gone', T + 2);
  assert.deepEqual([again.changed, again.error, again.entry], [false, null, lost]);
  refused(N.applyNoticeSlot(lost, 'fallback', FALLBACK, T + 2), 'SENDER_LOST');
  // The recipient can still acknowledge it, and the sender or local recovery can still withdraw it.
  assert.equal(step(N.applyNoticeReceipt(lost, T + 2)).state, 'received');
  assert.equal(step(N.applyNoticeWithdraw(lost, 'user', T + 2)).state, 'withdrawn');
  // Only a lost status is recorded, and only on a pending notice.
  assert.throws(() => N.applyNoticeSenderLost(e, 'alive', T), { code: 'INVALID_INPUT' });
  refused(N.applyNoticeSenderLost(step(N.applyNoticeReceipt(e, T)), 'gone', T + 1), 'RECEIVED');
});

test('an envelope dated slightly ahead of the service clock validates and reloads', () => {
  // Ordering uses service admission time, never the envelope's createdAt (F25).
  const { e } = fresh({ createdAt: NOW + 1000 });
  const received = step(N.applyNoticeReceipt(step(N.applyNoticeSlot(e, 'fallback', FALLBACK, NOW)), NOW + 1));
  assert.equal(received.notice.createdAt > received.route.receivedAt, true);
  assert.deepEqual(reload(received), stamped(received));
});

test('validation rejects malformed notice logs and routes', () => {
  const { n, e } = fresh();
  const pushed = step(N.applyNoticeSlot(e, 'push', PUSH, T));
  const received = step(N.applyNoticeReceipt(pushed, T + 1));
  const withdrawn = step(N.applyNoticeWithdraw(e, 'sender', T));
  const expired = step(N.applyNoticeClock(e, n.body.expiresAt));
  for (const good of [e, pushed, received, withdrawn, expired]) assert.deepEqual(reload(good), stamped(good));
  /** @param {object} entry @param {string} state @param {string} cause @param {number} at @param {object} [patch] */
  const append = (entry, state, cause, at, patch = {}) => ({ ...entry, ...patch, state, updatedAt: at, log: [...entry.log, { seq: null, at, state, cause }] });
  // Two reservations of one slot, even with the route showing only the latest.
  invalid(append(pushed, 'pending', 'slot:push', T + 2, { route: { ...pushed.route, push: { ...PUSH, at: T + 2 } } }));
  // A receipt before creation.
  invalid({ ...received, log: received.log.map((row) => row.cause === 'receipt' ? { ...row, at: NOW - 1 } : row), route: { ...received.route, receivedAt: NOW - 1 }, updatedAt: NOW - 1 });
  // A receipt row ahead of the creation row.
  invalid({ ...received, log: [received.log[2], received.log[0], received.log[1]], updatedAt: T });
  // A slot at or after expiry.
  const late = n.body.expiresAt;
  invalid(append(e, 'pending', 'slot:fallback', late, { route: { ...e.route, fallback: { ...FALLBACK, at: late } } }));
  // Route evidence that disagrees with the log.
  invalid({ ...pushed, route: { ...pushed.route, push: null } });
  invalid({ ...pushed, route: { ...pushed.route, push: { ...PUSH, at: T + 9 } } });
  invalid({ ...pushed, route: { ...pushed.route, push: { ...FALLBACK, at: T } } });
  invalid({ ...e, route: { ...e.route, fallback: { ...FALLBACK, at: T } } });
  invalid({ ...received, route: { ...received.route, receivedAt: null } });
  invalid({ ...e, route: { ...e.route, receivedAt: T } });
  // Transitions out of a terminal state, or into the wrong one.
  invalid(append(received, 'pending', 'slot:fallback', T + 2, { route: { ...received.route, fallback: { ...FALLBACK, at: T + 2 } } }));
  invalid(append(withdrawn, 'received', 'receipt', T + 2, { route: { ...withdrawn.route, receivedAt: T + 2 } }));
  invalid(append(e, 'expired', 'expiry', late - 1));
  invalid(append(e, 'received', 'withdrawal:sender', T, { withdrawal: { reason: 'sender' } }));
  invalid({ ...withdrawn, withdrawal: { reason: 'user' } });
  invalid({ ...withdrawn, withdrawal: null });
  invalid({ ...e, withdrawal: { reason: 'sender' } });
  invalid({ ...e, log: [{ ...e.log[0], cause: 'question' }] });
  // Frame, parties and bindings.
  invalid({ ...e, extra: true });
  invalid({ ...e, kind: 'notice' });
  invalid({ ...e, id: addressedNotice().n.id });
  invalid({ ...e, route: { ...e.route, sender: e.route.recipient } });
  invalid({ ...e, route: { ...e.route, recipient: { ...e.route.recipient, process: { pid: 1 } } } });
  invalid({ ...e, route: { ...e.route, extra: null } });
  invalid({ ...e, notice: { ...n, to: { kind: 'user' } } });
  // Sender-lost evidence: one mark, matching the log, before expiry, and no reservation after it.
  const lost = step(N.applyNoticeSenderLost(e, 'gone', T));
  assert.deepEqual(reload(lost), stamped(lost));
  invalid({ ...lost, route: { ...lost.route, senderLost: null } });
  invalid({ ...lost, route: { ...lost.route, senderLost: { status: 'replaced', at: T } } });
  invalid({ ...lost, route: { ...lost.route, senderLost: { status: 'gone', at: T + 1 } } });
  invalid({ ...e, route: { ...e.route, senderLost: { status: 'gone', at: T } } });
  invalid(append(lost, 'pending', 'sender:replaced', T + 1, { route: { ...lost.route, senderLost: { status: 'replaced', at: T + 1 } } }));
  invalid(append(e, 'pending', 'sender:alive', T, { route: { ...e.route, senderLost: { status: 'alive', at: T } } }));
  invalid(append(e, 'pending', 'sender:gone', late, { route: { ...e.route, senderLost: { status: 'gone', at: late } } }));
  invalid(append(lost, 'pending', 'slot:fallback', T + 1, { route: { ...lost.route, fallback: { ...FALLBACK, at: T + 1 } } }));
});

test('checkAddressedNotice needs a notice between two distinct bound agent parties', () => {
  const { n, sender, recipient } = addressedNotice();
  assert.deepEqual(checkAddressedNotice(n, sender.agentId, recipient.agentId), n);
  const reject = (message, from = sender.agentId, to = recipient.agentId) =>
    assert.throws(() => checkAddressedNotice(message, from, to), { code: 'INVALID_MESSAGE' });
  reject(addressedNotice({ to: { kind: 'agent', agentId: sender.agentId } }).n, sender.agentId, sender.agentId);
  reject({ ...n, to: { kind: 'user' } });
  reject({ ...n, from: { kind: 'user' } });
  reject(n, 'claude-code:other');
  reject(n, sender.agentId, 'codex:other');
  reject({ ...n, correlationId: addressedNotice().n.id });
  reject({ ...n, body: { ...n.body, level: 'urgent' } });
  reject(addressedQuestion().q, sender.agentId, 'claude-code:s2');
  assert.throws(() => N.createAddressedNotice(n, recipient, sender, NOW), { code: 'INVALID_MESSAGE' });
});
