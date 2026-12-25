// The lifecycle half of the public inbox contract (docs/questions.md, "Public inbox protocol"), proven at
// relay/inbox-client against a real service. Relay's internal client and stores only arrange scenes a
// public operation cannot make.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { INBOX_PROTOCOLS, connectInbox, replyMessage } from 'relay/inbox-client';
import { endLaunch, makeLaunch } from '../../../src/interaction/launch.js';
import { inboxPaths, loadStore } from '../../../src/interaction/store.js';
import { expectAnswers } from '../../../src/routes/index.js';
import { connectSocket } from '../../../src/serve/client.js';
import { openInbox } from '../../../src/serve/inbox.js';
import { codexQuestion, owner } from '../../fixtures/codex-question.js';
import { HANDLE, addressedNotice, addressedQuestion, addressedRegistry, noticeMessage, questionMessage, uuid } from '../../fixtures/interaction.js';
import { tempState } from '../../fixtures/relay-state.js';
import { startServe } from '../../fixtures/serve-instance.js';
import { until } from '../../fixtures/wait.js';

const LOCAL_USER = { kind: 'local-user' };
const lasting = (body = {}) => ({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3_600_000, ...body } });
async function connect(t, { env }, options = {}) {
  const phone = await connectInbox({ env, ...options });
  t.after(() => phone.close());
  return phone;
}
async function internal(t, { ready }) {
  const client = await connectSocket(ready.socketPath);
  t.after(() => client.close());
  return client;
}
async function ask(client, message, route) {
  const reply = await client.request('ask', { message, ...route });
  assert.equal(reply.entry?.state, 'pending', JSON.stringify(reply));
  return reply.entry;
}
const askDetached = (client, body) => ask(client, questionMessage(lasting({ native: null, ...body })), { waiter: null, handback: false });
// A hook's question, which the inbox takes only while the user is away.
const askHandback = (client) => ask(client, questionMessage(lasting()), { waiter: HANDLE, handback: true });
const answerTo = (entry, body = {}, surface = 'phone') => replyMessage(entry, 'answer', surface,
  { answerId: uuid(), outcome: 'answered', artifactRevision: null, values: { q1: { type: 'choice', optionIds: ['o2'] } }, ...body });
const deferOf = (entry) => replyMessage(entry, 'defer', 'phone', {});
const ids = ({ entries }) => entries.map((entry) => entry.id);
// A refusal carries its entry, which is what sets it apart from a request error or a fault.
function assertRefused(reply, code, entry, detail = {}) {
  const { reqId, error, ...rest } = reply;
  assert.equal(error?.code, code, JSON.stringify(reply));
  assert.deepEqual(rest, { ok: false, entry, ...detail });
}

test('negotiation: the default and a pinned version connect, and an unsupported one is refused with supported', async (t) => {
  const service = await startServe(t);
  const { version } = JSON.parse(await fs.readFile(new URL('../../../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(INBOX_PROTOCOLS, [1]);
  for (const options of [{}, { protocols: [1] }]) {
    const { protocol, schema, relay } = await connect(t, service, options);
    assert.deepEqual({ protocol, schema, relay }, { protocol: 1, schema: 1, relay: version });
  }
  // The public client refuses to offer a version it does not speak, so the service's own refusal needs a raw line.
  const socket = net.connect(service.ready.socketPath); t.after(() => socket.destroy());
  const lines = createInterface({ input: socket });
  const hello = async (protocols) => {
    socket.write(`${JSON.stringify({ reqId: 7, op: 'hello', protocols })}\n`);
    return JSON.parse((await once(lines, 'line'))[0]);
  };
  const { error, ...refused } = await hello([2]);
  assert.equal(error?.code, 'UNSUPPORTED_PROTOCOL');
  assert.deepEqual(refused, { reqId: 7, ok: false, supported: [1] });
  assert.equal((await hello([2, 1])).protocol, 1, 'one shared version is enough');
});

test('answer and defer: an answer is saved, and a defer releases a handback question or sends a detached one to the desktop', async (t) => {
  const service = await startServe(t), phone = await connect(t, service), hook = await internal(t, service);
  assert.equal((await phone.setPresence('away')).presence.mode, 'away');
  const handback = await askHandback(hook), detached = await askDetached(hook), asked = await askDetached(hook);

  const released = await phone.defer(deferOf((await phone.get(handback.id)).entry));
  assert.deepEqual([released.ok, released.entry?.state], [true, 'released'], JSON.stringify(released));
  const moved = await phone.defer(deferOf((await phone.get(detached.id)).entry));
  assert.deepEqual([moved.ok, moved.entry?.state, moved.entry?.presentation], [true, 'pending', 'desktop'], JSON.stringify(moved));
  const message = answerTo((await phone.get(asked.id)).entry), answered = await phone.answer(message);
  assert.deepEqual([answered.ok, answered.entry?.state], [true, 'answered'], JSON.stringify(answered));
  assert.deepEqual(answered.entry.answer, message);
  for (const { entry } of [released, moved, answered]) assert.deepEqual((await phone.get(entry.id)).entry, entry);
});

test('stale revision: an answer to another revision is refused with the expected one', async (t) => {
  const service = await startServe(t), phone = await connect(t, service);
  const asked = await askDetached(await internal(t, service), { class: 'artifact-review', artifact: { ref: 'doc:design', revision: 'r2' } });
  const stale = await phone.answer(answerTo(asked, { artifactRevision: 'r1' })), { entry } = await phone.get(asked.id);
  assertRefused(stale, 'STALE', entry, { revision: 'r2' });
  assert.deepEqual([entry.state, entry.answer, entry.messages], ['pending', null, []]);
  assert.equal((await phone.answer(answerTo(asked, { artifactRevision: stale.revision }))).entry.state, 'answered');
});

test('concurrent responses: one answer wins and the other learns the winner', async (t) => {
  const service = await startServe(t), phones = [await connect(t, service), await connect(t, service)];
  const asked = await askDetached(await internal(t, service));
  const messages = [answerTo(asked), answerTo(asked, { values: { q1: { type: 'choice', optionIds: ['o1'] } } })];
  const replies = await Promise.all(phones.map((phone, i) => phone.answer(messages[i])));
  const won = replies.findIndex((reply) => reply.ok), { entry } = await phones[0].get(asked.id);
  assert.notEqual(won, -1, JSON.stringify(replies));
  assert.deepEqual(replies[won].entry, entry);
  assert.deepEqual(entry.messages.map((row) => row.message), [messages[won]]);
  assertRefused(replies[1 - won], 'ALREADY_ANSWERED', entry, { answer: messages[won] });
});

test('idempotent retry after a lost reply: the same answerId returns the saved answer and adds none', async (t) => {
  // Holding the answer's write until the connection is gone makes the loss certain, whatever the disk's speed.
  let written = Promise.resolve();
  const io = { ...fs, rename: async (...args) => { await written; return fs.rename(...args); } };
  const service = await startServe(t, { io }), lost = await connect(t, service), phone = await connect(t, service);
  const asked = await askDetached(await internal(t, service));
  const first = answerTo(asked), hold = Promise.withResolvers();
  written = hold.promise;
  try {
    const outstanding = assert.rejects(lost.answer(first), { code: 'SERVE_UNAVAILABLE' });
    lost.close();
    await outstanding;
  } finally { hold.resolve(); }
  const saved = await until(async () => { const { entry } = await phone.get(asked.id); return entry.state === 'answered' && entry; },
    { what: 'the answer whose reply was lost' });
  assert.deepEqual(saved.answer, first);

  const again = answerTo(asked, { answerId: first.body.answerId });
  assert.notEqual(again.id, first.id);
  const retried = await (await connect(t, service)).answer(again);
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.deepEqual(retried.entry, saved);
  assert.deepEqual((await phone.get(asked.id)).entry.messages.map((row) => row.message), [first]);
});

test('restart and cursors: a cursor stays valid across a restart, and a watch replays from it, streams, and closes without a trace', async (t) => {
  const before = await startServe(t), early = await connect(t, before), hook = await internal(t, before);
  await early.setPresence('away');
  const [settled, answered, deferred, kept] = [await askHandback(hook), await askHandback(hook), await askHandback(hook), await askHandback(hook)];
  assert.equal((await early.defer(deferOf(settled))).entry.state, 'released');
  const { seq, entries } = await early.list();

  const after = await before.restart(), phone = await connect(t, after);
  // Pending entries are listed at any cursor. The settled one is not: the cursor still covers it.
  for (const listed of [await phone.list(), await phone.list({ since: seq })]) assert.deepEqual([listed.seq, listed.entries], [seq, entries]);
  const events = [], watching = await phone.watch(seq, (event) => events.push(event));
  assert.deepEqual([watching.ok, watching.seq, events], [true, seq, []]);

  const client = await connect(t, after);
  const changes = [(await client.answer(answerTo(answered))).entry, (await client.defer(deferOf(deferred))).entry];
  assert.deepEqual(changes.map((entry) => entry.state), ['answered', 'released']);
  await until(() => events.length >= changes.length, { what: 'the live pushes' });
  assert.deepEqual(events, changes.map((entry) => ({ type: 'entry', entry })));
  assert.deepEqual(ids(await client.list({ since: seq })), [kept.id, answered.id, deferred.id]);
  assert.deepEqual(ids(await client.list()), [kept.id, answered.id]);

  const resumed = await connect(t, after), replayed = [];
  const { seq: caughtUp } = await resumed.watch(seq, (event) => replayed.push(event));
  assert.deepEqual(replayed, events, 'the replay is complete when watch resolves');
  const listed = await client.list({ since: 0 });
  assert.equal(caughtUp, listed.seq);
  for (const watcher of [phone, resumed]) { watcher.close(); await watcher.closed; }
  const { reqId, ...unchanged } = await client.list({ since: 0 });
  assert.deepEqual(unchanged, { ok: true, seq: listed.seq, entries: listed.entries });
});

// Writes one entry of every hidden kind, and a connector's question, straight into a state directory:
// runServe takes no registry reader or hold verifier, so a running service cannot be brought to admit them.
async function seedPrivateEntries(stateDir) {
  const { store } = await loadStore(stateDir), launch = () => makeLaunch({ id: uuid(), launcher: HANDLE, label: 'worker' }, Date.now());
  const open = await store.put(launch()), ended = await store.put(endLaunch(await store.put(launch()), Date.now(), 'left'));
  const { q, sender, recipient } = addressedQuestion(lasting());
  // A distinct process per session: two registry rows on one process make both bindings ambiguous.
  const noticeTo = { agentId: 'codex:s3', process: { ...HANDLE, pid: 4545 } };
  const { n } = addressedNotice({ to: { kind: 'agent', agentId: noticeTo.agentId }, ...lasting() });
  const agents = addressedRegistry(sender, recipient, noticeTo); // the sessions a broadcast stays open for
  const { inbox } = await openInbox({ stateDir, expectAnswers, addressedAdmission: true, noticeAdmission: true, broadcastAdmission: true,
    readAgents: async () => agents, quietHost: { host: HANDLE.host, readRegistry: async () => ({ generation: 'seed', revision: 1, agents }), verify: async ({ call }) => call === 'authorize' ? { authorized: true } : null },
    processOps: { probe: () => ({ status: 'alive' }) } });
  await inbox.setPresence('away');
  const { createdAt, body } = lasting(), asked = codexQuestion({ createdAt }), connector = { ...asked, body: { ...asked.body, ...body } };
  assert.equal((await inbox.codexAsk(connector, owner)).error, null);
  assert.equal((await inbox.addressed.submit(sender, recipient, q)).error, null);
  assert.equal((await inbox.addressed.submit(sender, noticeTo, n)).error, null);
  const soon = Date.now() + 1_800_000, hold = { id: uuid(), actor: LOCAL_USER, deadline: soon, expiresAt: soon + 60_000, exemption: null };
  await inbox.quietHost.open(hold);
  const broadcast = await inbox.broadcast.open({ id: uuid(), actor: LOCAL_USER, proposal: { purpose: 'information', deadline: soon, text: 'private broadcast' } });
  await inbox.idle();
  return { connector, hidden: { question: q.id, notice: n.id, hold: hold.id, broadcast: broadcast.id, launch: open.id, 'ended launch': ended.id } };
}

test('redaction and hidden kinds: connector ownership never shows, and hidden entries are absent everywhere', async (t) => {
  const { stateDir } = await tempState(t), { connector, hidden } = await seedPrivateEntries(stateDir);
  const service = await startServe(t, { stateDir }), phone = await connect(t, service);
  const { entriesDir, rejectedDir } = inboxPaths(stateDir), names = [connector.id, ...Object.values(hidden)].map((id) => `${id}.json`);
  assert.deepEqual((await fs.readdir(entriesDir)).sort(), names.sort(), 'the service kept every seeded entry');
  assert.deepEqual(await fs.readdir(rejectedDir), []);

  const { entry } = await phone.get(connector.id), events = [];
  assert.deepEqual(entry.route, { handback: true, waiter: null });
  assert.deepEqual(entry.question, connector);
  const { seq, entries } = await phone.list({ since: 0 });
  assert.deepEqual(entries, [entry]);
  assert.equal((await phone.watch(0, (event) => events.push(event))).ok, true);
  assert.deepEqual(events, [{ type: 'entry', entry }]);

  for (const [kind, id] of Object.entries({ ...hidden, 'no entry at all': uuid() })) {
    const target = { ...entry, id };
    for (const reply of [await phone.get(id), await phone.answer(answerTo(target)), await phone.defer(deferOf(target))]) {
      const { reqId, ...refusal } = reply;
      assert.deepEqual(refusal, { ok: false, error: { code: 'NOT_FOUND', message: 'NOT_FOUND' }, entry: null }, kind);
    }
  }
  assert.equal((await phone.list()).seq, seq, 'the refused requests changed nothing');

  // Change every hidden entry that can still change, then one the public view has: a watch hears only the last.
  const local = await internal(t, service), actor = LOCAL_USER;
  for (const [op, fields] of [['agent.withdraw', { actor, id: hidden.question }], ['agent.withdraw', { actor, id: hidden.notice }],
    ['broadcast.close', { actor, id: hidden.broadcast, revision: 1, operationId: uuid() }],
    ['quiet-host.leave', { id: hidden.launch }], ['quiet-host.close', { actor, id: hidden.hold, operationId: uuid() }]]) {
    const reply = await local.request(op, fields);
    assert.equal(reply.ok, true, `${op}: ${JSON.stringify(reply)}`);
  }
  const { entry: deferred } = await phone.defer(deferOf(entry));
  assert.deepEqual([deferred.state, deferred.route], ['released', entry.route]);
  assert.ok(deferred.seq > seq + 5, 'the hidden entries did change');
  assert.deepEqual(events.slice(1), [{ type: 'entry', entry: deferred }]);
  assert.deepEqual((await phone.list({ since: 0 })).entries, [deferred]);
});

test('notice pass-through: a posted notice is the same in list, get and watch', async (t) => {
  const service = await startServe(t), phone = await connect(t, service), local = await internal(t, service), live = [], replayed = [];
  await phone.watch(0, (event) => live.push(event));
  const notice = noticeMessage(lasting({ title: 'Build done', text: 'All green.', level: 'warn' }));
  const posted = await local.request('notify', { message: notice });
  assert.equal(posted.ok, true, JSON.stringify(posted));

  const { entry } = await phone.get(notice.id);
  assert.deepEqual([entry.kind, entry.state, entry.notice], ['notice', 'active', notice]);
  assert.deepEqual((await phone.list()).entries, [entry]);
  await (await connect(t, service)).watch(0, (event) => replayed.push(event));
  for (const events of [live, replayed]) assert.deepEqual(events, [{ type: 'entry', entry }]);
});

test('surface policy: a phone may decline or defer an authorization, never grant it', async (t) => {
  const service = await startServe(t), phone = await connect(t, service), hook = await internal(t, service);
  const authorization = () => askDetached(hook, { class: 'authorization' });
  const declined = await authorization(), deferred = await authorization(), granted = await authorization();

  assertRefused(await phone.answer(answerTo(declined)), 'LOCAL_ONLY', declined);
  const refusal = answerTo(declined, { outcome: 'declined', values: {} }), saved = await phone.answer(refusal);
  assert.deepEqual([saved.ok, saved.entry?.state, saved.entry?.answer], [true, 'answered', refusal], JSON.stringify(saved));
  const moved = await phone.defer(deferOf(deferred));
  assert.deepEqual([moved.ok, moved.entry?.presentation], [true, 'desktop'], JSON.stringify(moved));
  // The caller asserts the surface: the same answer from the desktop is accepted.
  assert.equal((await phone.answer(answerTo(granted, {}, 'desktop'))).entry.state, 'answered');
});

test('unavailable relay: connecting fails visibly and leaves the state directory as it was', async (t) => {
  const { stateDir } = await tempState(t), absent = join(stateDir, 'absent');
  for (const RELAY_STATE_DIR of [absent, stateDir]) await assert.rejects(connectInbox({ env: { RELAY_STATE_DIR } }), { code: 'SERVE_UNAVAILABLE' });
  await assert.rejects(fs.access(absent), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(stateDir), []);
});

test('independent startup: a state directory is all the service needs to serve the public client', async (t) => {
  const service = await startServe(t);
  assert.deepEqual(Object.keys(service.env), ['RELAY_STATE_DIR']);
  assert.deepEqual(service.ready, { socketPath: join(service.env.RELAY_STATE_DIR, 'serve.sock'), httpPort: null });
  const { reqId, ...listed } = await (await connect(t, service)).list();
  assert.deepEqual(listed, { ok: true, seq: 0, entries: [] });
});
