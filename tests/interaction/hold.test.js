import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { HANDLE, NOW, addressedQuestion, noticeMessage, questionMessage } from '../fixtures/interaction.js';
import { tempState } from '../fixtures/relay-state.js';
import { broadcast, member, writerRow } from '../fixtures/writer-hold/entry.js';
import * as broadcasts from '../../src/interaction/broadcast.js';
import * as holds from '../../src/interaction/hold.js';
import * as lifecycle from '../../src/interaction/lifecycle.js';
import { loadStore, RETENTION_MS } from '../../src/interaction/store.js';

const quiet = () => holds.makeHold({ id: randomUUID(), openedAt: NOW, deadline: NOW + 50, expiresAt: NOW + 100,
  exemption: null, host: HANDLE.host, snapshot: null, rows: [] });
const frame = (entry) => ({ ...entry, seq: 1, log: entry.log.map(row => ({ ...row, seq: 1 })) });

test('mixed purpose records survive reopen without appearing in the quiet-host index', async (t) => {
  const { stateDir } = await tempState(t);
  const { store } = await loadStore(stateDir);
  const question = lifecycle.createEntry(questionMessage(), { handback: false, waiter: null, now: NOW });
  const current = await store.put(quiet());
  const { q, sender, recipient } = addressedQuestion();
  const entries = [current, await store.put(lifecycle.createAddressedEntry(q, sender, recipient, NOW))];
  for (const entry of [question, lifecycle.createNotice(noticeMessage(), { now: NOW }), broadcast('information'),
    broadcast(), broadcast('save-for-shutdown')]) entries.push(await store.put(entry));
  assert.deepEqual(store.activeHolds(), [current]);
  const reopened = await loadStore(stateDir);
  assert.deepEqual(reopened.rejected, []);
  assert.deepEqual(reopened.store.all(), entries);
  assert.deepEqual(reopened.store.activeHolds(), [current]);
  for (const indexed of [store.blockingHolds(), reopened.store.blockingHolds()]) {
    assert.deepEqual(indexed.map(entry => entry.purpose).sort(), ['quiet-host', 'save-for-shutdown', 'shared-subsystem']);
  }
  assert.equal(reopened.store.seq(), entries.at(-1).seq);
});

test('a deadline closes quiet and information but preserves both strong purposes until discharge', async (t) => {
  const { stateDir } = await tempState(t);
  const { store } = await loadStore(stateDir);
  const expired = [];
  for (const entry of [quiet(), broadcast('information'), broadcast(), broadcast('save-for-shutdown')]) {
    assert.equal(lifecycle.nextDeadline(entry), NOW + 100);
    const elapsed = lifecycle.applyClock(entry, NOW + 100).entry;
    assert.equal(lifecycle.nextDeadline(elapsed), null);
    if (entry.purpose === 'information' || entry.purpose === 'quiet-host') {
      assert.equal(elapsed.close.reason, 'expiry');
      expired.push(entry.id);
    } else {
      assert.equal(elapsed.acquisitionEnded, true);
      assert.equal(elapsed.close, null);
    }
    await store.put(elapsed);
  }
  const reloaded = await loadStore(stateDir);
  assert.deepEqual(reloaded.rejected, []);
  assert.deepEqual(new Set(await reloaded.store.prune(NOW + 100 + RETENTION_MS)), new Set(expired));
  assert.equal(reloaded.store.all().length, 2);
});

test('information seals on final receipt, empty inventory, withdrawal or the deadline', () => {
  const notice = broadcast('information'), op = randomUUID();
  const received = broadcasts.receiveBroadcast(notice, member, notice.revision, op, NOW + 10);
  assert.equal(received.entry.close.reason, 'received');
  assert.deepEqual(broadcasts.receiveBroadcast(received.entry, member, notice.revision, op, NOW + 20).result, received.result);
  assert.equal(broadcasts.receiveBroadcast(received.entry, member, notice.revision, op, NOW + 20).changed, false);
  const empty = lifecycle.applyClock(broadcast('information', { rows: [] }), NOW).entry;
  assert.equal(empty.close.reason, 'empty');
  assert.equal(empty.rows.length, 0);
  const expired = lifecycle.applyClock(notice, notice.deadline).entry;
  assert.throws(() => broadcasts.receiveBroadcast(expired, member, notice.revision, op, notice.deadline), { code: 'CLOSED_HOLD' });
  const withdrawn = broadcasts.closeBroadcast(notice, notice.issuer, notice.revision, randomUUID(), NOW + 10);
  assert.equal(withdrawn.entry.close.reason, 'withdrawn');
  assert.throws(() => broadcasts.receiveBroadcast(withdrawn.entry, member, notice.revision, op, NOW + 20), { code: 'CLOSED_HOLD' });
});

test('stored broadcasts reject bad content, duplicate incarnations and illegal milestones', () => {
  const exemption = { member, reason: 'operate', releaser: false };
  const receipt = { operationId: randomUUID(), digest: '0'.repeat(64), at: NOW, revision: 1, result: { received: true } };
  for (const entry of [
    broadcast('information', { text: 'line\nbreak' }),
    broadcast('information', { text: 'é'.repeat(129) }),
    broadcast('information', { rows: [{ ...writerRow(), parked: receipt }] }),
    broadcast('save-for-shutdown', { exemption }),
    broadcast('shared-subsystem', { rows: [writerRow(), writerRow()] }),
    broadcast('shared-subsystem', { rows: [{ ...writerRow(), received: { ...receipt, digest: 'bad' } }] }),
    broadcast('shared-subsystem', { rows: [{ ...writerRow(), decision: { ...receipt, result: { accepted: true, reason: null } } }] }),
  ]) assert.throws(() => lifecycle.validateEntry(frame(entry)), { code: 'INVALID_ENTRY' });
});

test('the pinned verifier exchange has exact digests and separate evidence dispositions', async () => {
  const fixture = JSON.parse(await readFile(new URL('../fixtures/writer-hold/exchange.json', import.meta.url)));
  assert.equal(fixture.schema, 1);
  assert.deepEqual(fixture.cases.map(row => row.expected), ['incomplete', 'held', 'incomplete', 'released']);
  for (const { reply, sha256 } of fixture.cases) {
    assert.equal(broadcasts.broadcastDigest(reply), sha256);
    assert.equal(broadcasts.validBroadcastObservation(reply.observation), true);
    assert.deepEqual(reply.request.recipient, member);
    assert.equal(reply.request.configuration, reply.observation.configuration);
    assert.equal(reply.observation.discharged, reply.request.permitted === 'discharge');
  }
});

test('full escaped cohort can replace evidence past cumulative capacity and discharge after reopen', async (t) => {
  const { stateDir } = await tempState(t);
  let { store } = await loadStore(stateDir);
  const text = '"'.repeat(256);
  const limit = broadcasts.STRONG_HOLD_LIMITS;
  const rows = Array.from({ length: limit.rows }, (_, index) => writerRow({
    agentId: 'codex:' + '🚀'.repeat(246) + index, process: HANDLE,
  }, index === 15 ? 'entrant' : 'issuance'));
  const deadline = NOW + 1000;
  const milestone = (at, result, revision = 1) => ({
    operationId: randomUUID(), digest: broadcasts.broadcastDigest(result), at, revision, result,
    ...('received' in result || 'accepted' in result ? {} : {requestedBy:{kind:'local-user'},
      outcome:revision === 2 ? 'released' : 'observation' in result ? 'incomplete' : 'quiescent'}),
  });
  function observed(revision, at, overrides = {}) {
    return { revision, configuration: text, observedAt: at, refs: [text, text, text.slice(0, 28)],
      park: 'all', resources: true, handoff: true, fence: 'sustained', discharged: false, missing: null, ...overrides };
  }
  let entry = await store.put(broadcast('shared-subsystem', { deadline, rows, scope: text, configuration: text,
    snapshot: text, gaps: Array(4).fill(text), membershipRevision: 2 }));
  const updated = entry.rows.map(row => ({
    ...row, route: text, received: milestone(NOW + 1, { received: true }),
    decision: milestone(NOW + 2, { accepted: true, reason: null }),
    parked: milestone(NOW + 3, observed(1, NOW + 3)), quiescent: milestone(NOW + 4, observed(2, NOW + 4)),
    invalidation: milestone(NOW + 5, { reason: text, observation: observed(3, NOW + 5, {
      refs: [text], fence: 'lost', missing: text.slice(0, 20),
    }) }),
  }));
  const encoded = value => Buffer.byteLength(JSON.stringify(value));
  const oversized = observed(4, NOW + 6, { refs: Array(4).fill(text) });
  assert.ok(encoded(milestone(NOW + 6, oversized)) > limit.milestoneBytes);
  await assert.rejects(store.put(broadcasts.updateBroadcast(entry, NOW + 6, 'observe', { rows: [
    { ...updated[0], observation: milestone(NOW + 6, oversized) }, ...updated.slice(1),
  ] })), { code: 'INVALID_ENTRY' });
  let cumulative = 0;
  for (let revision = 4; revision <= 38; revision++) {
    const at = NOW + 5 + revision;
    const observation = milestone(at, observed(revision, at));
    cumulative += encoded(observation) * limit.rows;
    entry = await store.put(broadcasts.updateBroadcast(entry, at, text,
      { rows: updated.map(row => ({ ...row, observation })) }));
  }
  assert.ok(cumulative > holds.HOLD_LIMITS.bytes);
  assert.ok(encoded(entry) <= holds.HOLD_LIMITS.bytes);
  assert.equal(entry.log.length, holds.HOLD_LIMITS.log);
  ({ store } = await loadStore(stateDir));
  assert.deepEqual(store.get(entry.id), entry);
  const cut = NOW + 50;
  entry = await store.put(broadcasts.closeBroadcast(entry, entry.issuer, 1, randomUUID(), cut).entry);
  assert.equal(store.blockingHolds().length, 1);
  const released = entry.rows.map(row => ({ ...row, released: milestone(cut + 1,
    observed(39, cut + 1, { park: null, resources: false, handoff: false, fence: null, discharged: true }), 2) }));
  entry = await store.put(broadcasts.updateBroadcast(entry, cut + 1, 'discharge', { rows: released }));
  assert.equal(entry.rows.length, limit.rows);
  assert.equal(store.blockingHolds().length, 0);
  assert.deepEqual(await store.prune(cut + 1 + RETENTION_MS), [entry.id]);
});

test('a stored hold with a malformed binding is an invalid entry, and the predicates answer false for one', () => {
  // Break caught: the binding check threw INVALID_INPUT out of a true-or-false predicate, so its caller never answered.
  const bad = { agentId: member.agentId, process: { ...HANDLE, pid: 0 } };
  const observation = { revision: 1, configuration: 'c', refs: ['r'], fenced: null, load: null, stopped: true, ended: false,
    discharged: false, continued: null, withheld: null, missing: null, root: member };
  assert.equal(holds.validObservation(observation), true);
  assert.equal(holds.validObservation({ ...observation, root: bad }), false);
  const row = { agentId: member.agentId, process: member.process, source: 'issuance', root: null, live: 'alive', receivedAt: null,
    waits: [{ id: randomUUID(), process: HANDLE }], waited: true, observation: null, unavailable: false, woke: false };
  const exempt = { member, reason: 'issuer', releaser: true };
  const hold = (patch) => ({ ...quiet(), rows: [row], ...patch });
  assert.doesNotThrow(() => holds.validateHold(hold({ exemption: exempt, exemptLive: 'alive' })));
  for (const [name, patch] of Object.entries({
    process: { rows: [{ ...row, process: bad.process }] }, root: { rows: [{ ...row, root: bad }] },
    wait: { rows: [{ ...row, waits: [{ id: randomUUID(), process: bad.process }] }] },
    exemption: { exemption: { ...exempt, member: bad }, exemptLive: 'alive' } })) {
    assert.throws(() => holds.validateHold(hold(patch)), { code: 'INVALID_ENTRY' }, name);
  }
  const strong = broadcast('shared-subsystem', { rows: [writerRow()] });
  const parked = { operationId: randomUUID(), digest: '0'.repeat(64), at: strong.openedAt, revision: 1, requestedBy: bad, outcome: 'unknown',
    result: { revision: 1, configuration: strong.configuration, observedAt: strong.openedAt, refs: [], park: null, resources: false, handoff: false, fence: null, discharged: false, missing: 'none' } };
  assert.doesNotThrow(() => broadcasts.validateBroadcast(strong));
  for (const [name, patch] of Object.entries({
    issuer: { issuer: bad }, exemption: { exemption: { ...exempt, member: bad } },
    process: { rows: [{ ...writerRow(), process: bad.process }] }, requestedBy: { rows: [{ ...writerRow(), observation: parked }] } })) {
    assert.throws(() => broadcasts.validateBroadcast({ ...strong, ...patch }), { code: 'INVALID_ENTRY' }, name);
  }
  assert.doesNotThrow(() => broadcasts.validateBroadcast({ ...strong, rows: [{ ...writerRow(), observation: { ...parked, requestedBy: member } }] }));
});
