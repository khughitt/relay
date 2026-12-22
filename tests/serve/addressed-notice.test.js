import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createProcessOps } from '../../src/index.js';
import { tempState } from '../fixtures/relay-state.js';
import { openInbox } from '../../src/serve/inbox.js';
import { serveSocket } from '../../src/serve/socket.js';
import { connectSocket } from '../../src/serve/client.js';
import { expectAnswers } from '../../src/routes/index.js';
import { addressedNotice, addressedQuestion, addressedRegistry, answerMessage, HANDLE, OTHER_HANDLE, NOW } from '../fixtures/interaction.js';
import { monotonicMs } from '../../src/identity/addressed.js';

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
  // Every notice state is a valid filter.
  assert.equal((await client.c.request('agent.receive', { actor: recipient, id: n.id, revision: null })).ok, true);
  const byState = async (states) => (await client.c.request('agent.list', { actor: recipient, since: 0, kinds: ['notice'], states })).entries?.map((e) => e.id);
  assert.deepEqual([await byState(['received']), await byState(['pending']), await byState(['withdrawn', 'expired'])], [[n.id], [], []]);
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

// A Claude Code recipient that can receive questions, broadcasts and notices at one Stop, served over the socket.
async function stopWorld(t) {
  const p = await tempState(t);
  const sender = { agentId: 'claude-code:s1', process: HANDLE };
  const recipient = { agentId: 'claude-code:s2', process: OTHER_HANDLE };
  const state = { now: NOW, registry: addressedRegistry(sender, recipient, third), dead: new Set(), unknown: new Set(), reads: 0 };
  const open = async () => (await openInbox({
    stateDir: p.stateDir, expectAnswers, clock: () => state.now, addressedAdmission: true, noticeAdmission: true, broadcastAdmission: true,
    readAgents: async () => { state.reads++; return state.registry; },
    processOps: { probe: (handle) => ({ status: state.unknown.has(handle.pid) ? 'unknown' : state.dead.has(handle.pid) ? 'dead' : 'alive' }) },
    quietHost: { host: HANDLE.host, readRegistry: async () => ({ generation: 'fixture', revision: 1, agents: state.registry }),
      verify: async (request) => ({ request, authorized: true, configuration: 'fixture' }) },
  })).inbox;
  let served = 0;
  /** Serve an inbox on its own socket and return its attempt call. */
  const serve = async (inbox) => {
    const socketPath = join(p.stateDir, `serve-${++served}.sock`);
    const server = await serveSocket({ inbox, socketPath, processOps: createProcessOps(), reattachMs: 60000, log: () => {} });
    t.after(() => server.close());
    const client = await connectSocket(socketPath); t.after(() => client.close());
    return (fields = {}) => client.request('agent.attempt', { actor: recipient, deadline: monotonicMs() + 5000, ...fields });
  };
  const notice = (patch = {}) => addressedNotice({ createdAt: NOW, to: { kind: 'agent', agentId: recipient.agentId }, ...patch }).n;
  const question = () => addressedQuestion({ createdAt: NOW, body: { expiresAt: NOW + 60_000 } }).q;
  return { p, sender, recipient, state, open, serve, notice, question };
}
const TURN_END = { notices: { boundary: 'turn-end' } }, MID_TURN = { notices: { boundary: 'mid-turn' } };
const ids = (rows) => (rows ?? []).map((row) => row.id);

test('an unopted attempt keeps its reply shape and never reserves a notice slot', async (t) => {
  const { sender, recipient, open, serve, notice, question } = await stopWorld(t);
  const inbox = await open(), attempt = await serve(inbox);
  const n = notice(), q = question();
  await inbox.addressed.submit(sender, recipient, n);
  await inbox.addressed.submit(sender, recipient, q);
  const plain = await attempt();
  assert.deepEqual(Object.keys(plain), ['reqId', 'ok', 'requests']);
  assert.deepEqual(plain.requests, [{ id: q.id, sender: sender.agentId }]);
  const mixed = await attempt({ includeBroadcasts: true });
  assert.deepEqual(Object.keys(mixed), ['reqId', 'ok', 'requests', 'broadcasts']);
  const saved = inbox.retained().find((e) => e.id === n.id);
  assert.deepEqual([saved.route.push, saved.route.fallback], [null, null]);
});

test('the turn-end batch fills notices after questions and broadcasts, up to four items', async (t) => {
  const { sender, recipient, open, serve, notice, question } = await stopWorld(t);
  const inbox = await open(), attempt = await serve(inbox);
  const questions = [question(), question(), question()];
  const notices = [notice(), notice()];
  for (const n of notices) await inbox.addressed.submit(sender, recipient, n);
  for (const q of questions) await inbox.addressed.submit(sender, recipient, q);
  const first = await attempt(TURN_END);
  assert.deepEqual([first.ok, ids(first.requests).length, ids(first.notices)], [true, 3, [notices[0].id]]);
  assert.deepEqual(first.notices, [{ id: notices[0].id, sender: sender.agentId }]);
  const byId = (id) => inbox.retained().find((e) => e.id === id);
  // Attempt evidence is durable before the reply: a fresh reader sees the reserved fallback.
  assert.deepEqual((await open()).retained().find((e) => e.id === notices[0].id).route.fallback,
    { boundary: 'turn-end', route: 'claude-code:Stop', at: NOW });
  assert.equal(byId(notices[1].id).route.fallback, null);
  // Questions are presented again at each Stop until received; each notice spends its one fallback.
  const second = await attempt(TURN_END);
  assert.deepEqual([ids(second.requests).length, ids(second.notices)], [3, [notices[1].id]]);
  assert.deepEqual(ids((await attempt(TURN_END)).notices), []);
});

test('a notice row that would not fit the reply ends the batch with its slot unused', async (t) => {
  const { sender, recipient, open, notice } = await stopWorld(t);
  const inbox = await open();
  const [a, b] = [notice(), notice()];
  for (const n of [a, b]) await inbox.addressed.submit(sender, recipient, n);
  const rows = await inbox.addressed.attemptNotices(recipient, 'turn-end', monotonicMs() + 5000, 4, (candidate) => candidate.length < 2);
  assert.deepEqual(ids(rows), [a.id]);
  assert.equal(inbox.retained().find((e) => e.id === b.id).route.fallback, null);
});

test('a reply that would pass 8192 bytes stops the notice batch', async () => {
  const { withinReply, REPLY_BYTES } = await import('../../src/serve/addressed-notice.js');
  const row = { id: '00000000-0000-4000-8000-000000000000', sender: `claude-code:${'x'.repeat(256)}` };
  assert.equal(REPLY_BYTES, 8192);
  assert.equal(withinReply({ requests: [], notices: [row] }), true);
  assert.equal(withinReply({ requests: [], broadcasts: [{ pad: 'x'.repeat(8000) }], notices: [row] }), false);
  // The reqId the client adds is counted at its widest.
  const edge = (pad) => ({ requests: [], notices: [], pad: 'x'.repeat(pad) });
  const fit = Array.from({ length: 8192 }, (_, n) => n).findLast((n) => withinReply(edge(n)));
  assert.equal(Buffer.byteLength(JSON.stringify({ reqId: Number.MAX_SAFE_INTEGER, ok: true, ...edge(fit) })) + 1, REPLY_BYTES);
});

test('mid-turn attempts reserve only the push slot and leave questions and broadcasts untouched', async (t) => {
  const { sender, recipient, open, serve, notice, question } = await stopWorld(t);
  const inbox = await open(), attempt = await serve(inbox);
  const n = notice(), q = question(), bid = '11111111-1111-4111-8111-111111111111';
  await inbox.addressed.submit(sender, recipient, n);
  await inbox.addressed.submit(sender, recipient, q);
  await inbox.broadcast.open({ id: bid, actor: LOCAL, proposal: { purpose: 'information', deadline: NOW + 60_000, text: 'fixture' } });
  const before = inbox.retained().filter((e) => e.id !== n.id).map((e) => e.seq);
  const mid = await attempt(MID_TURN);
  assert.deepEqual(Object.keys(mid), ['reqId', 'ok', 'notices']);
  assert.deepEqual(mid.notices, [{ id: n.id, sender: sender.agentId }]);
  assert.deepEqual(inbox.retained().filter((e) => e.id !== n.id).map((e) => e.seq), before);
  const saved = inbox.retained().find((e) => e.id === n.id);
  assert.deepEqual([saved.route.push, saved.route.fallback], [{ boundary: 'mid-turn', route: 'claude-code:PreToolUse', at: NOW }, null]);
  assert.deepEqual(ids((await attempt(MID_TURN)).notices), []);
  // The fallback is still owed at the next turn end.
  assert.deepEqual(ids((await attempt(TURN_END)).notices), [n.id]);
});

test('concurrent attempts race for one slot', async (t) => {
  const { sender, recipient, open, serve, notice } = await stopWorld(t);
  const inbox = await open();
  const [a, b] = [await serve(inbox), await serve(inbox)];
  const n = notice();
  await inbox.addressed.submit(sender, recipient, n);
  const replies = await Promise.all([a(TURN_END), b(TURN_END), a(TURN_END)]);
  assert.deepEqual(replies.map((r) => ids(r.notices).length).sort(), [0, 0, 1]);
  // After a restart the reserved slot is still used.
  const restarted = await serve(await open());
  assert.deepEqual(ids((await restarted(TURN_END)).notices), []);
  const log = (await open()).retained().find((e) => e.id === n.id).log;
  assert.equal(log.filter((row) => row.cause === 'slot:fallback').length, 1);
});

test('uncertain binding reserves no slot', async (t) => {
  const { sender, recipient, state, open, serve, notice } = await stopWorld(t);
  const inbox = await open(), attempt = await serve(inbox);
  const n = notice();
  await inbox.addressed.submit(sender, recipient, n);
  const unused = () => { const e = inbox.retained().find((x) => x.id === n.id); return [e.route.push, e.route.fallback]; };
  state.unknown.add(sender.process.pid);
  for (const fields of [TURN_END, MID_TURN]) assert.deepEqual(ids((await attempt(fields)).notices), []);
  assert.deepEqual(unused(), [null, null]);
  // Uncertainty leaves no trace: once the binding is confirmed again, the notice is presented.
  state.unknown.clear();
  assert.equal(inbox.retained().find((x) => x.id === n.id).route.senderLost, null);
  assert.deepEqual(ids((await attempt(TURN_END)).notices), [n.id]);
});

test('a gone or replaced sender durably drops the notice from both boundaries; the recipient can still read and receive it', async (t) => {
  const { p, sender, recipient, state, open, serve, notice } = await stopWorld(t);
  const inbox = await open(), attempt = await serve(inbox);
  const client = await connectSocket(join(p.stateDir, 'serve-1.sock')); t.after(() => client.close());
  const pending = async (boundary) => (await client.request('agent.pending', { actor: recipient, boundary })).pending;
  const saved = (id) => inbox.retained().find((x) => x.id === id);
  const gone = notice(), replaced = notice();
  await inbox.addressed.submit(sender, recipient, gone);
  state.dead.add(sender.process.pid);
  // A mid-turn attempt that finds the sender gone records it, so later tool calls skip the presenter.
  assert.deepEqual(ids((await attempt(MID_TURN)).notices), []);
  assert.deepEqual(saved(gone.id).route.senderLost, { status: 'gone', at: state.now });
  assert.deepEqual([saved(gone.id).state, saved(gone.id).log.at(-1).cause], ['pending', 'sender:gone']);
  assert.deepEqual([await pending('mid-turn'), await pending('turn-end')], [false, false]);
  // The mark survives a restart, and a later attempt makes no further write.
  const restarted = await open(), again = await serve(restarted);
  const seq = restarted.retained().find((x) => x.id === gone.id).seq;
  assert.deepEqual(ids((await again(TURN_END)).notices), []);
  assert.equal(restarted.retained().find((x) => x.id === gone.id).seq, seq);
  assert.equal((await restarted.addressed.get(recipient, gone.id)).entry.id, gone.id);
  assert.equal((await restarted.addressed.receive(recipient, gone.id, null)).entry.state, 'received');
  // A replaced sender is recorded the same way at the turn end.
  state.dead.clear();
  await restarted.addressed.submit(sender, recipient, replaced);
  state.dead.add(sender.process.pid);
  state.registry = addressedRegistry({ ...sender, process: { ...HANDLE, pid: 5555 } }, recipient, third);
  assert.deepEqual(ids((await again(TURN_END)).notices), []);
  assert.deepEqual(restarted.retained().find((x) => x.id === replaced.id).route.senderLost?.status, 'replaced');
  assert.deepEqual(restarted.retained().find((x) => x.id === replaced.id).route.fallback, null);
});

test('the fallback is used once, then the notice is for manual read only; a receipt suppresses both slots', async (t) => {
  const { sender, recipient, state, open, serve, notice } = await stopWorld(t);
  const inbox = await open(), attempt = await serve(inbox);
  const once = notice(), read = notice(), late = notice({ body: { expiresAt: NOW + 10 } });
  for (const n of [once, read, late]) await inbox.addressed.submit(sender, recipient, n);
  await inbox.addressed.receive(recipient, read.id, null);
  state.now = NOW + 10;
  assert.deepEqual(ids((await attempt(TURN_END)).notices), [once.id]);
  // A Stop pointer is the last one: the recipient's own next tool call, often the read itself, never repeats it.
  for (const fields of [TURN_END, TURN_END, MID_TURN]) assert.deepEqual(ids((await attempt(fields)).notices), []);
  // With nothing eligible the index answers alone: no registry read or binding probe.
  const reads = state.reads;
  assert.deepEqual(ids((await attempt(MID_TURN)).notices), []);
  assert.equal(state.reads, reads);
  assert.equal((await inbox.addressed.get(recipient, once.id)).entry.state, 'pending');
  assert.equal(inbox.addressed.pendingNotices(recipient, 'mid-turn'), false);
  const settled = Object.fromEntries(inbox.retained().map((e) => [e.id, [e.state, e.route?.push ?? null, e.route?.fallback ?? null]]));
  assert.deepEqual(settled[read.id], ['received', null, null]);
  assert.deepEqual(settled[late.id], ['expired', null, null]);
});

test('attempt refuses a malformed notices selector', async (t) => {
  const { open, serve } = await stopWorld(t);
  const attempt = await serve(await open());
  for (const notices of [true, {}, { boundary: 'idle' }, { boundary: 'turn-end', extra: 1 }]) {
    const reply = await attempt({ notices });
    assert.deepEqual([reply.ok, reply.error.code], [false, 'INVALID_INPUT'], JSON.stringify(notices));
  }
  const both = await attempt({ ...MID_TURN, includeBroadcasts: true });
  assert.deepEqual([both.ok, both.error.code], [false, 'INVALID_INPUT']);
});

test('status never infers display', async (t) => {
  const { sender, recipient, open, serve, notice } = await stopWorld(t);
  const inbox = await open(), attempt = await serve(inbox);
  const n = notice();
  await inbox.addressed.submit(sender, recipient, n);
  const view = async () => {
    const s = await inbox.addressed.status(sender, n.id);
    return { ...s.routeEvidence, slots: [s.entry.route.push?.boundary ?? null, s.entry.route.fallback?.boundary ?? null] };
  };
  const unconfirmed = { disposition: 'route unconfirmed', boundaries: { 'mid-turn': 'route unconfirmed', 'turn-end': 'route unconfirmed' } };
  assert.deepEqual(await view(), { ...unconfirmed, manualCoordination: true, slots: [null, null] });
  // Spent slots, a reply and silence afterwards are attempts, not display.
  await attempt(MID_TURN);
  await attempt(TURN_END);
  assert.deepEqual(await view(), { ...unconfirmed, manualCoordination: true, slots: ['mid-turn', 'turn-end'] });
  await inbox.addressed.receive(recipient, n.id, null);
  const received = await inbox.addressed.status(sender, n.id);
  assert.deepEqual([received.entry.state, received.routeEvidence.manualCoordination, received.routeEvidence.disposition],
    ['received', false, 'route unconfirmed']);
  // A withdrawn notice was never received, and still offers no manual coordination.
  const withdrawn = notice();
  await inbox.addressed.submit(sender, recipient, withdrawn);
  await inbox.addressed.withdraw(sender, withdrawn.id);
  const gone = await inbox.addressed.status(sender, withdrawn.id);
  assert.deepEqual([gone.entry.route.receivedAt, gone.routeEvidence.manualCoordination], [null, false]);
});

test('no route is waiting for boundary without installation identity', async (t) => {
  const { sender, recipient, open, serve, notice } = await stopWorld(t);
  const inbox = await open(), attempt = await serve(inbox);
  const n = notice();
  await inbox.addressed.submit(sender, recipient, n);
  for (let call = 0; call < 5; call++) {
    await attempt(MID_TURN);
    await attempt(TURN_END);
    const evidence = (await inbox.addressed.get(recipient, n.id)).routeEvidence;
    assert.equal(evidence.disposition, 'route unconfirmed');
    assert.ok(!JSON.stringify(evidence).includes('waiting for boundary'));
  }
});

test('status reports the recipient harness route matrix and binding evidence independently', async (t) => {
  // The default fixture recipient is a Codex session: a mid-turn route exists, turn end and blocked waits do not (R3).
  const { n, sender, recipient, state, open } = await world(t);
  const inbox = await open();
  await inbox.addressed.submit(sender, recipient, n);
  const codex = await inbox.addressed.status(sender, n.id);
  assert.deepEqual(codex.routeEvidence, { disposition: 'route unconfirmed; blocked wait unsupported; turn-end unsupported',
    boundaries: { 'mid-turn': 'route unconfirmed', 'turn-end': 'unsupported' }, manualCoordination: true });
  assert.deepEqual(codex.bindings, { sender: 'alive', recipient: 'alive' });
  // A gone sender changes the binding evidence only.
  state.dead.add(sender.process.pid);
  state.registry = addressedRegistry(recipient, third);
  const gone = await inbox.addressed.status(LOCAL, n.id);
  assert.deepEqual([gone.bindings.sender, gone.routeEvidence.disposition], ['sender gone', codex.routeEvidence.disposition]);
  // A harness with no notice route reports unsupported at both boundaries.
  const pi = { agentId: 'pi:s9', process: { ...HANDLE, pid: 4646 } };
  state.dead.clear();
  state.registry = addressedRegistry(sender, pi, third);
  const piNotice = addressedNotice({ to: { kind: 'agent', agentId: pi.agentId } }).n;
  await inbox.addressed.submit(sender, pi, piNotice);
  assert.deepEqual((await inbox.addressed.status(sender, piNotice.id)).routeEvidence,
    { disposition: 'unsupported', boundaries: { 'mid-turn': 'unsupported', 'turn-end': 'unsupported' }, manualCoordination: true });
  // Attempts follow the same table: no row, no reservation.
  state.registry = addressedRegistry(sender, recipient, pi, third);
  const attempt = (member, boundary) => inbox.addressed.attemptNotices(member, boundary, monotonicMs() + 5000, 4, () => true);
  assert.deepEqual([await attempt(pi, 'mid-turn'), await attempt(pi, 'turn-end'), await attempt(recipient, 'turn-end')], [[], [], []]);
  assert.deepEqual(ids(await attempt(recipient, 'mid-turn')), [n.id]);
  const slots = Object.fromEntries(inbox.retained().map((e) => [e.id, [e.route.push?.route ?? null, e.route.fallback]]));
  assert.deepEqual([slots[piNotice.id], slots[n.id]], [[null, null], ['codex:PreToolUse', null]]);
});

test('agent.pending answers from the index alone and a positive hint is revalidated at commit', async (t) => {
  const { p, sender, recipient, state, open, serve, notice } = await stopWorld(t);
  const inbox = await open(), attempt = await serve(inbox);
  const client = await connectSocket(join(p.stateDir, 'serve-1.sock')); t.after(() => client.close());
  const pending = async (boundary, actor = recipient) => (await client.request('agent.pending', { actor, boundary }));
  const reads = state.reads;
  assert.deepEqual(await pending('mid-turn'), { reqId: 1, ok: true, pending: false });
  // A submission racing an empty lookup is eligible at the next boundary.
  const n = notice();
  await inbox.addressed.submit(sender, recipient, n);
  const readsBefore = state.reads;
  assert.equal((await pending('mid-turn')).pending, true);
  assert.equal((await pending('turn-end')).pending, true);
  assert.equal((await pending('mid-turn', third)).pending, false);
  assert.equal(state.reads, readsBefore, 'a lookup does no registry read');
  assert.ok(reads <= readsBefore);
  // Each boundary has its own answer: a spent push slot leaves the turn-end fallback pending.
  assert.deepEqual(ids((await attempt(MID_TURN)).notices), [n.id]);
  assert.deepEqual([(await pending('mid-turn')).pending, (await pending('turn-end')).pending], [false, true]);
  // The hint can be stale: the notice is withdrawn after a positive lookup, and the attempt reserves nothing.
  assert.equal((await pending('turn-end')).pending, true);
  await inbox.addressed.withdraw(sender, n.id);
  assert.deepEqual(ids((await attempt(TURN_END)).notices), []);
  assert.equal((await pending('turn-end')).pending, false);
  for (const boundary of ['idle', undefined]) {
    const reply = await client.request('agent.pending', { actor: recipient, boundary });
    assert.deepEqual([reply.ok, reply.error.code], [false, 'INVALID_INPUT']);
  }
  assert.equal((await client.request('agent.pending', { actor: { agentId: 'nope' }, boundary: 'mid-turn' })).ok, false);
});
