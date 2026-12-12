import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createProcessOps } from '../../src/index.js';
import { tempState } from '../fixtures/relay-state.js';
import { openInbox } from '../../src/serve/inbox.js';
import { serveSocket } from '../../src/serve/socket.js';
import { connectSocket } from '../../src/serve/client.js';
import { expectAnswers } from '../../src/routes/index.js';
import { addressedNotice, addressedQuestion, addressedRegistry, answerMessage, HANDLE, NOW } from '../fixtures/interaction.js';

const LOCAL = { kind: 'local-user' };
const third = { agentId: 'claude-code:third', process: { ...HANDLE, pid: 4444 } };

// One service state directory whose clock, registry rows and dead processes a test can change between calls.
async function world(t) {
  const p = await tempState(t);
  const { n, sender, recipient } = addressedNotice();
  const state = { now: NOW, registry: addressedRegistry(sender, recipient, third), dead: new Set() };
  const open = async ({ addressedAdmission = true, noticeAdmission = true } = {}) => (await openInbox({
    stateDir: p.stateDir, expectAnswers, clock: () => state.now, addressedAdmission, noticeAdmission,
    readAgents: async () => state.registry,
    processOps: { probe: (handle) => ({ status: state.dead.has(handle.pid) ? 'dead' : 'alive' }) },
  })).inbox;
  return { p, n, sender, recipient, state, open };
}
const code = async (promise) => { try { const r = await promise; return r.error?.code ?? null; } catch (error) { return error.code; } };

test('question admission alone emits no notice: both admission flags are required', async (t) => {
  const { n, sender, recipient, open } = await world(t);
  for (const [addressedAdmission, noticeAdmission] of [[false, false], [true, false], [false, true]]) {
    const inbox = await open({ addressedAdmission, noticeAdmission });
    await assert.rejects(inbox.addressed.submit(sender, recipient, n), { code: 'ADMISSION_DISABLED' }, `${addressedAdmission} ${noticeAdmission}`);
    assert.deepEqual([inbox.seq(), inbox.retained()], [0, []]);
  }
  const inbox = await open();
  const saved = await inbox.addressed.submit(sender, recipient, n);
  assert.deepEqual([saved.error, saved.entry.kind, saved.entry.state, saved.entry.seq], [null, 'addressed-notice', 'pending', 1]);
  // Persisted before the reply: a fresh reader of the same directory sees it.
  assert.equal((await open()).get(n.id), null);
  assert.deepEqual((await open()).retained().map((e) => e.id), [n.id]);
});

test('first admission checks the deadline, creation time and both bindings; replay is exempt', async (t) => {
  const { n, sender, recipient, state, open } = await world(t);
  const inbox = await open();
  const submit = (message, to = recipient, from = sender) => code(inbox.addressed.submit(from, to, message));
  assert.equal(await submit({ ...n, createdAt: NOW + 1001 }), 'INVALID_MESSAGE');
  assert.equal(await submit({ ...n, body: { ...n.body, expiresAt: NOW } }), 'INVALID_MESSAGE');
  assert.equal(await submit(n, null), 'BINDING_UNCONFIRMED');
  assert.equal(await submit(n, { ...recipient, agentId: 'codex:other' }), 'INVALID_MESSAGE');
  assert.equal(await submit(n, sender, sender), 'INVALID_MESSAGE');
  assert.equal(await submit(addressedQuestion().q), 'INVALID_MESSAGE');
  state.dead.add(recipient.process.pid);
  assert.equal(await submit(n), 'BINDING_UNCONFIRMED');
  // The sender's process exited and a new process now owns its session ID: the original binding is replaced.
  state.dead = new Set([sender.process.pid]);
  state.registry = addressedRegistry({ ...sender, process: { ...HANDLE, pid: 5555 } }, recipient, third);
  assert.equal(await submit(n), 'BINDING_UNCONFIRMED');
  assert.equal(inbox.seq(), 0);
  state.dead.clear();
  state.registry = addressedRegistry(sender, recipient, third);
  assert.equal(await submit({ ...n, createdAt: NOW + 1000 }), null);
  state.now = n.body.expiresAt + 5;
  const replay = await inbox.addressed.submit(sender, recipient, { ...n, createdAt: NOW + 1000 });
  assert.deepEqual([replay.error, replay.entry.state], [null, 'expired']);
});

test('an identical retry returns the saved notice whatever happened to the recipient, and never retargets it (F22)', async (t) => {
  const { n, sender, recipient, state, open } = await world(t);
  let inbox = await open();
  const original = await inbox.addressed.submit(sender, recipient, n);
  const replacement = { ...recipient, process: { ...recipient.process, pid: 6666 } };
  const same = async (to, label) => {
    const r = await inbox.addressed.submit(sender, to, n);
    assert.equal(r.error, null, label);
    assert.deepEqual([r.entry.id, r.entry.seq, r.entry.route.recipient], [n.id, original.entry.seq, recipient], label);
  };
  state.dead.add(recipient.process.pid);
  await same(recipient, 'recipient exited');
  state.registry = addressedRegistry(sender, replacement, third);
  await same(replacement, 'recipient replaced');
  await same(null, 'no recipient');
  inbox = await open({ addressedAdmission: false, noticeAdmission: false });
  await same(recipient, 'admission closed');
  // The replacement process is never the recipient: it cannot read or acknowledge the notice.
  assert.equal(await code(inbox.addressed.get(replacement, n.id)), 'NOT_FOUND');
  assert.equal(await code(inbox.addressed.receive(replacement, n.id, null)), 'NOT_FOUND');
  assert.equal(await code(inbox.addressed.submit(sender, recipient, { ...n, body: { ...n.body, text: 'changed' } })), 'ID_CONFLICT');
  assert.equal(await code(inbox.addressed.submit(third, recipient, { ...n, from: { kind: 'agent', agentId: third.agentId } })), 'ID_CONFLICT');
  // A sender whose own binding is gone cannot replay; local recovery still reads status.
  state.dead.add(sender.process.pid);
  state.registry = addressedRegistry({ ...sender, process: { ...HANDLE, pid: 5555 } }, replacement, third);
  assert.equal(await code(inbox.addressed.submit(sender, null, n)), 'BINDING_UNCONFIRMED');
  const recovered = await inbox.addressed.status(LOCAL, n.id);
  assert.deepEqual([recovered.error, recovered.bindings.sender, recovered.entry.state], [null, 'sender replaced', 'pending']);
  assert.equal(inbox.seq(), original.entry.seq);
});

test('each actor sees only its own rows of the notice contract', async (t) => {
  const { n, sender, recipient, state, open } = await world(t);
  const inbox = await open();
  await inbox.addressed.submit(sender, recipient, n);
  // Reads by the recipient have no receipt effect; anyone else is told the notice does not exist.
  const read = await inbox.addressed.get(recipient, n.id);
  assert.deepEqual([read.error, read.entry.route.receivedAt, read.entry.notice], [null, null, n]);
  for (const actor of [sender, third]) assert.equal(await code(inbox.addressed.get(actor, n.id)), 'NOT_FOUND');
  for (const actor of [recipient, third]) {
    assert.equal(await code(inbox.addressed.status(actor, n.id)), 'NOT_FOUND');
    assert.equal(await code(inbox.addressed.withdraw(actor, n.id)), 'NOT_FOUND');
  }
  assert.equal(await code(inbox.addressed.receive(sender, n.id, null)), 'NOT_FOUND');
  assert.equal(await code(inbox.addressed.receive(third, n.id, 'r1')), 'NOT_FOUND');
  // The wrong kind is refused only for the caller that would otherwise be authorized.
  const answer = { ...answerMessage(n, { surface: 'cli' }), from: n.to };
  assert.equal(await code(inbox.addressed.answer(recipient, answer)), 'NOT_A_QUESTION');
  assert.equal(await code(inbox.addressed.answer(third, answer)), 'NOT_FOUND');
  assert.equal(await code(inbox.addressed.take(sender, n.id)), 'NOT_A_QUESTION');
  assert.equal(await code(inbox.addressed.take(LOCAL, n.id)), 'NOT_A_QUESTION');
  assert.equal(await code(inbox.addressed.take(third, n.id)), 'NOT_FOUND');
  // A notice receipt takes no revision.
  assert.equal(await code(inbox.addressed.receive(recipient, n.id, 'r1')), 'INVALID_INPUT');
  const status = await inbox.addressed.status(sender, n.id);
  assert.deepEqual([status.entry.state, status.routeEvidence.manualCoordination], ['pending', true]);
  state.now = NOW + 7;
  const received = await inbox.addressed.receive(recipient, n.id, null);
  assert.deepEqual([received.error, received.entry.state, received.entry.route.receivedAt], [null, 'received', NOW + 7]);
  state.now = NOW + 9;
  assert.equal((await inbox.addressed.receive(recipient, n.id, null)).entry.route.receivedAt, NOW + 7);
  const late = await inbox.addressed.withdraw(sender, n.id);
  assert.deepEqual([late.error.code, late.entry.state], ['RECEIVED', 'received']);
  assert.equal((await inbox.addressed.status(LOCAL, n.id)).routeEvidence.manualCoordination, false);
});

test('withdrawal by the sender or local recovery keeps the first outcome, and expiry comes first', async (t) => {
  const { sender, recipient, state, open } = await world(t);
  const inbox = await open();
  const [a, b, c] = [addressedNotice().n, addressedNotice().n, addressedNotice().n];
  for (const n of [a, b, c]) await inbox.addressed.submit(sender, recipient, n);
  const first = await inbox.addressed.withdraw(sender, a.id);
  assert.deepEqual([first.error, first.entry.state, first.entry.withdrawal], [null, 'withdrawn', { reason: 'sender' }]);
  const again = await inbox.addressed.withdraw(LOCAL, a.id);
  assert.deepEqual([again.error, again.entry.withdrawal, again.entry.seq], [null, { reason: 'sender' }, first.entry.seq]);
  assert.deepEqual((await inbox.addressed.withdraw(LOCAL, b.id)).entry.withdrawal, { reason: 'user' });
  assert.equal(await code(inbox.addressed.receive(recipient, a.id, null)), 'WITHDRAWN');
  state.now = c.body.expiresAt;
  const expired = await inbox.addressed.receive(recipient, c.id, null);
  assert.deepEqual([expired.error.code, expired.entry.state, inbox.get(c.id)], ['EXPIRED', 'expired', null]);
  assert.equal((await inbox.addressed.status(sender, c.id)).entry.state, 'expired');
});

test('unopted list and watch never see notices, live or on since replay (F24)', async (t) => {
  const { p, n, sender, recipient, open } = await world(t);
  const inbox = await open();
  const socketPath = join(p.stateDir, 'serve.sock');
  const server = await serveSocket({ inbox, socketPath, processOps: createProcessOps(), reattachMs: 60000, log: () => {} });
  t.after(() => server.close());
  const connect = async () => { const c = await connectSocket(socketPath); t.after(() => c.close()); const pushes = []; c.onPush((e) => pushes.push(e)); return { c, pushes }; };
  const { q } = addressedQuestion({ to: { kind: 'agent', agentId: recipient.agentId }, createdAt: NOW });
  const old = await connect(), aware = await connect(), client = await connect();
  assert.equal((await old.c.request('agent.watch', { actor: recipient, since: 0 })).ok, true);
  assert.equal((await aware.c.request('agent.watch', { actor: recipient, since: 0, kinds: ['question', 'notice'] })).ok, true);
  assert.equal((await client.c.request('agent.submit', { actor: sender, recipient, message: n })).ok, true);
  assert.equal((await client.c.request('agent.submit', { actor: sender, recipient, message: q })).ok, true);
  await Promise.all([old.c.request('presence.get'), aware.c.request('presence.get')]);
  assert.deepEqual(old.pushes.map((e) => e.entry.id), [q.id]);
  assert.deepEqual(aware.pushes.map((e) => e.entry.id), [n.id, q.id]);
  for (const [kinds, ids] of [[undefined, [q.id]], [['question'], [q.id]], [['notice'], [n.id]], [['notice', 'question'], [n.id, q.id]]]) {
    const again = await connect();
    assert.equal((await again.c.request('agent.watch', { actor: recipient, since: 0, ...(kinds ? { kinds } : {}) })).ok, true, String(kinds));
    assert.deepEqual(again.pushes.map((e) => e.entry.id), ids, `watch replay ${kinds}`);
    const listed = await client.c.request('agent.list', { actor: recipient, since: 0, ...(kinds ? { kinds } : {}) });
    assert.deepEqual(listed.entries.map((e) => e.id), ids, `list ${kinds}`);
  }
  for (const kinds of [[], ['notice', 'notice'], ['hold'], 'notice']) {
    assert.equal((await client.c.request('agent.list', { actor: recipient, kinds })).error.code, 'INVALID_INPUT', JSON.stringify(kinds));
    assert.equal((await client.c.request('agent.watch', { actor: recipient, kinds })).error.code, 'INVALID_INPUT', JSON.stringify(kinds));
  }
  // The sender's own list is not the recipient's.
  assert.deepEqual((await client.c.request('agent.list', { actor: sender, kinds: ['notice'] })).entries, []);
});

test('notices stay out of the inbox, phone fetch, notify and seen', async (t) => {
  const { p, n, sender, recipient, open } = await world(t);
  const inbox = await open();
  const socketPath = join(p.stateDir, 'serve.sock');
  const server = await serveSocket({ inbox, socketPath, processOps: createProcessOps(), reattachMs: 60000, log: () => {} });
  t.after(() => server.close());
  const client = await connectSocket(socketPath); t.after(() => client.close());
  const watcher = await connectSocket(socketPath); t.after(() => watcher.close());
  const pushes = [];
  watcher.onPush((e) => pushes.push(e));
  assert.equal((await watcher.request('watch', { since: 0 })).ok, true);
  assert.equal((await client.request('agent.submit', { actor: sender, recipient, message: n })).ok, true);
  // A socket retry may omit the recipient; a new question may not.
  const retry = await client.request('agent.submit', { actor: sender, message: n });
  assert.deepEqual([retry.ok, retry.entry.id, retry.entry.seq], [true, n.id, 1]);
  assert.equal((await client.request('agent.submit', { actor: sender, message: addressedQuestion().q })).error.code, 'INVALID_INPUT');
  for (const [op, fields] of [['get', { id: n.id }], ['seen', { id: n.id }], ['take', { id: n.id }]]) {
    const reply = await client.request(op, fields);
    assert.deepEqual([reply.ok, reply.error.code, reply.entry], [false, 'NOT_FOUND', null], op);
  }
  const collision = { ...n, to: { kind: 'user' } };
  assert.deepEqual([(await client.request('notify', { message: collision })).error.code], ['ID_CONFLICT']);
  assert.deepEqual((await client.request('list', { since: 0 })).entries, []);
  await watcher.request('presence.get');
  assert.deepEqual(pushes, []);
  assert.equal(await inbox.fetch(n.id), null);
});
