import { createProcessOps } from '../../src/index.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { tempState } from '../fixtures/relay-state.js';
import { spawnLines } from '../fixtures/spawn-lines.js';
import { openInbox } from '../../src/serve/inbox.js';
import { serveSocket } from '../../src/serve/socket.js';
import { connectSocket } from '../../src/serve/client.js';
import { expectAnswers } from '../../src/routes/index.js';
import { questionMessage, answerMessage, deferMessage, withdrawalMessage, noticeMessage, HANDLE, OTHER_HANDLE, addressedQuestion, addressedAnswer, addressedRegistry } from '../fixtures/interaction.js';
import { EXPIRY_MS } from '../../src/routes/claude-code.js';
import { until, nextCall, settledYet, turn } from '../fixtures/wait.js';

const waiterFile = new URL('../fixtures/socket-waiter.js', import.meta.url).pathname;
async function setup(t, { io, ...addressedOptions } = {}) {
  const p = await tempState(t), socketPath = join(p.stateDir, 'serve.sock');
  const { inbox } = await openInbox({ stateDir: p.stateDir, expectAnswers, ...addressedOptions, ...(io ? { io } : {}) });
  await inbox.setPresence('away');
  const server = await serveSocket({ inbox, socketPath, processOps: createProcessOps(), reattachMs: 60000, log: () => {} });
  t.after(() => server.close());
  const client = await connectSocket(socketPath); t.after(() => client.close());
  return { p, inbox, socketPath, client, server };
}
async function waiter(t, ctx, handback = false) {
  const q = questionMessage({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3_600_000 } });
  const file = join(ctx.p.stateDir, `${q.id}.msg.json`); await fs.writeFile(file, JSON.stringify(q));
  const w = spawnLines(t, waiterFile, [ctx.socketPath, file, String(handback)]);
  const r = await w.next((m) => m.op === 'ask');
  assert.equal(r.ok, true, JSON.stringify(r));
  return { q, w };
}
// A client connection whose close the test can see the service handle: it first waits on a question
// of its own, and the service's close handler reports that question's asker gone at once.
async function closable(t, ctx) {
  const conn = await connectSocket(ctx.socketPath); t.after(() => conn.close());
  const now = Date.now(), sentinel = questionMessage({ createdAt: now,
    body: { expiresAt: now + 3_600_000, native: { harness: 'claude-code', sessionId: 's1', callId: 'toolu_sentinel' } } });
  const reply = await conn.request('ask', { message: sentinel, waiter: HANDLE, handback: false });
  assert.deepEqual([reply.ok, reply.entry?.state], [true, 'pending']);
  return { conn, sentinel, async close() {
    const seen = nextCall(ctx.inbox, 'askerGone', (id) => id === sentinel.id);
    conn.close(); await seen;
  } };
}

test('the socket is private and answers unknown ops and bad JSON with errors', async (t) => {
  const { socketPath, client } = await setup(t);
  assert.equal((await fs.stat(socketPath)).mode & 0o777, 0o600);
  assert.equal((await client.request('fly')).error.code, 'UNKNOWN_OP');
  assert.equal((await client.request('answer', { message: { nope: 1 } })).error.code, 'INVALID_MESSAGE');
});
test('a waiter receives state lines: answered, then its own handed', async (t) => {
  const ctx = await setup(t), { q, w } = await waiter(t, ctx);
  assert.equal((await ctx.client.request('answer', { message: answerMessage(q) })).ok, true);
  assert.equal((await w.next((m) => m.type === 'state' && m.entry.state === 'answered')).entry.id, q.id);
  w.send('handed');
  assert.equal((await w.next((m) => m.op === 'handed')).entry.state, 'handed');
});
test('handed refuses a malformed question ID', async (t) => {
  const { client } = await setup(t);
  const reply = await client.request('handed', { id: 'invalid', waiter: HANDLE });
  assert.equal(reply.error.code, 'INVALID_MESSAGE');
});
test('handed refuses a notice ID', async (t) => {
  const { client } = await setup(t), notice = noticeMessage();
  assert.equal((await client.request('notify', { message: notice })).ok, true);
  const reply = await client.request('handed', { id: notice.id, waiter: HANDLE });
  assert.deepEqual([reply.ok, reply.error.code, reply.entry?.kind], [false, 'NOT_A_QUESTION', 'notice']);
});
test('pipelined seen waits for the preceding notify to commit', async (t) => {
  const { client, p, server } = await setup(t), notice = noticeMessage();
  const [notified, seen] = await Promise.all([
    client.request('notify', { message: notice }),
    client.request('seen', { id: notice.id }),
  ]);
  assert.equal(notified.ok, true);
  assert.equal(seen.ok, true, JSON.stringify(seen));
  assert.deepEqual([seen.entry.id, seen.entry.seen], [notice.id, true]);
  await server.close();
  const { inbox } = await openInbox({ stateDir: p.stateDir, expectAnswers });
  assert.equal(inbox.get(notice.id).seen, true);
});
test('a waiter killed while pending withdraws its question (asker-gone)', async (t) => {
  const ctx = await setup(t), { q, w } = await waiter(t, ctx);
  w.child.kill('SIGKILL'); await w.exited;
  await until(() => ctx.inbox.get(q.id).state !== 'pending', { what: 'the service to handle the waiter death' });
  assert.deepEqual([ctx.inbox.get(q.id).state, ctx.inbox.get(q.id).withdrawal], ['withdrawn', { reason: 'asker-gone' }]);
});
test('a waiter killed after an answer leaves it undeliverable; a replay still returns it', async (t) => {
  const ctx = await setup(t), { q, w } = await waiter(t, ctx), a = answerMessage(q);
  await ctx.client.request('answer', { message: a });
  await w.next((m) => m.type === 'state' && m.entry.state === 'answered');
  w.child.kill('SIGKILL'); await w.exited;
  await until(() => ctx.inbox.get(q.id).state !== 'answered', { what: 'the service to handle the waiter death' });
  assert.equal(ctx.inbox.get(q.id).state, 'undeliverable');
  const replay = await ctx.client.request('answer', { message: a });
  assert.deepEqual([replay.ok, replay.entry.state], [true, 'undeliverable']);
});
test('socket ask stores the clamped expiry, reattaches an identical resend and refuses a question with no route', async (t) => {
  const ctx = await setup(t), createdAt = Date.now();
  const q = questionMessage({ createdAt, body: { expiresAt: createdAt + 30 * 24 * 3_600_000 } });
  const first = await ctx.client.request('ask', { message: q, waiter: HANDLE, handback: false });
  assert.deepEqual([first.ok, first.entry.question.body.expiresAt], [true, createdAt + EXPIRY_MS]);
  const again = await ctx.client.request('ask', { message: q, waiter: HANDLE, handback: false });
  assert.deepEqual([again.ok, again.entry.seq], [true, first.entry.seq]);
  const codex = questionMessage({ createdAt, body: { expiresAt: createdAt + 3_600_000, native: { harness: 'codex', sessionId: 's', callId: 'c' } } });
  const refused = await ctx.client.request('ask', { message: codex, waiter: HANDLE, handback: false });
  assert.deepEqual([refused.ok, refused.error.code], [false, 'UNSUPPORTED_ROUTE']);
  assert.equal((await ctx.client.request('get', { id: codex.id })).error.code, 'NOT_FOUND');
});
test('handed from another process is NOT_WAITER', async (t) => {
  const ctx = await setup(t), { q } = await waiter(t, ctx);
  await ctx.client.request('answer', { message: answerMessage(q) });
  assert.equal((await ctx.client.request('handed', { id: q.id, waiter: OTHER_HANDLE })).error.code, 'NOT_WAITER');
});
test('a defer on a handback route reaches the waiter as released', async (t) => {
  const ctx = await setup(t), { q, w } = await waiter(t, ctx, true);
  await ctx.client.request('defer', { message: deferMessage(q) });
  assert.equal((await w.next((m) => m.type === 'state' && m.entry.state === 'released')).entry.id, q.id);
});
test('watch replays since a seq and then pushes changes and presence', async (t) => {
  const ctx = await setup(t), { q } = await waiter(t, ctx);
  const watcher = await connectSocket(ctx.socketPath); t.after(() => watcher.close());
  const pushes = []; watcher.onPush((m) => pushes.push(m));
  const first = await watcher.request('watch', { since: 0 });
  assert.equal(typeof first.seq, 'number');
  assert.ok(pushes.some((m) => m.type === 'entry' && m.entry.id === q.id));
  pushes.length = 0;
  await ctx.client.request('presence.set', { mode: 'here' });
  await ctx.client.request('withdraw', { message: { ...answerMessage(q), kind: 'withdrawal', body: { reason: 'user' } } });
  await watcher.request('presence.get'); // its reply follows every push the service sent before it
  assert.deepEqual(pushes.map((m) => m.type), ['presence', 'entry']);
});
// docs/questions.md ("Local socket protocol"): a watch resumes after its cursor. The cursor must exclude a non-terminal entry (kept)
// and a terminal one (closed), each last changed at or before it; the replay is exactly the newer
// entries in order, pushed before the watch reply, and live changes follow.
test('watch resumes after its cursor, replaying exactly the newer entries before live ones', async (t) => {
  const ctx = await setup(t), { inbox } = ctx;
  const fresh = () => questionMessage({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3_600_000 } });
  const ask = (q) => inbox.ask(q, { handback: false, waiter: HANDLE });
  const older = fresh(), kept = fresh(), closed = fresh(), later = fresh();
  await ask(older); await ask(kept); await ask(closed); await inbox.withdraw(closed.id, withdrawalMessage(closed));
  const mark = inbox.seq();
  assert.deepEqual([inbox.get(older.id).seq, inbox.get(kept.id).seq, inbox.get(closed.id).seq], [1, 2, mark]);
  await ask(later); await inbox.answer(older.id, answerMessage(older));
  const watcher = await connectSocket(ctx.socketPath); t.after(() => watcher.close());
  const pushes = []; watcher.onPush((m) => { if (m.type === 'entry') pushes.push([m.entry.seq, m.entry.id, m.entry.state]); });
  const watching = await watcher.request('watch', { since: mark });
  assert.deepEqual([watching.ok, watching.seq], [true, mark + 2]);
  assert.deepEqual(pushes, [[mark + 1, later.id, 'pending'], [mark + 2, older.id, 'answered']]);
  await inbox.withdraw(later.id, withdrawalMessage(later));
  await watcher.request('presence.get'); // its reply follows every push the service sent before it
  assert.deepEqual(pushes.slice(2), [[mark + 3, later.id, 'withdrawn']]);
  const listed = await ctx.client.request('list', { since: mark });
  assert.deepEqual(listed.entries.map((e) => [e.seq, e.id]), [[2, kept.id], [mark + 2, older.id], [mark + 3, later.id]]);
});
test('watch refuses a present cursor that is not a nonnegative safe integer, and the connection can still watch', async (t) => {
  const ctx = await setup(t), baseline = ctx.inbox.subscribers();
  for (const since of [-1, 1.5, '3', null, 2 ** 53, {}]) {
    const r = await ctx.client.request('watch', { since });
    assert.deepEqual([r.ok, r.error?.code], [false, 'INVALID_INPUT'], JSON.stringify(since));
  }
  assert.equal(ctx.inbox.subscribers(), baseline);
  assert.equal((await ctx.client.request('watch', {})).ok, true);
  assert.equal(ctx.inbox.subscribers(), baseline + 1);
});
test('list refuses an invalid since or states instead of widening or substring-matching the selection', async (t) => {
  const ctx = await setup(t), { q } = await waiter(t, ctx);
  await ctx.client.request('answer', { message: answerMessage(q) });
  for (const fields of [{ since: null }, { since: -1 }, { since: '0' }, { since: 0.5 }, { states: 'answered' }, { states: null },
    { states: ['answered', 'lost'] }, { states: [1] }, { states: {} }]) {
    const r = await ctx.client.request('list', fields);
    assert.deepEqual([r.ok, r.error?.code], [false, 'INVALID_INPUT'], JSON.stringify(fields));
  }
  for (const [fields, ids] of [[{}, [q.id]], [{ since: 0 }, [q.id]], [{ states: ['answered'] }, [q.id]], [{ states: ['pending', 'active'] }, []], [{ states: [] }, []]]) {
    const r = await ctx.client.request('list', fields);
    assert.deepEqual([r.ok, r.entries.map((e) => e.id)], [true, ids], JSON.stringify(fields));
  }
});
test('a watcher that disconnects while its registration is queued leaves no listener', async (t) => {
  let release, reached = null;
  t.after(() => release?.());
  const io = { ...fs, rename: async (from, to) => { if (reached && to.endsWith('.json')) { const r = reached; reached = null; r(); await new Promise((g) => { release = g; }); } return fs.rename(from, to); } };
  const ctx = await setup(t, { io }), { q } = await waiter(t, ctx);
  const baseline = ctx.inbox.subscribers(), watcher = await closable(t, ctx);
  const hit = new Promise((r) => { reached = r; });
  const answering = ctx.client.request('answer', { message: answerMessage(q) });
  await hit; // the answer's write is paused, so the watch below waits in the queue
  const queued = nextCall(ctx.inbox, 'watch');
  const watching = watcher.conn.request('watch', { since: 0 }).catch((error) => error.code);
  await queued; // the registration has reached the inbox and waits behind the paused write
  await watcher.close(); // the service has handled the close while the registration is still queued
  release(); await answering; await ctx.inbox.idle();
  assert.equal(ctx.inbox.subscribers(), baseline);
  assert.equal(await watching, 'SERVE_UNAVAILABLE');
  assert.equal(ctx.inbox.get(watcher.sentinel.id).state, 'withdrawn');
});
test('withdraw over the socket accepts only user and asker reasons', async (t) => {
  const ctx = await setup(t), { q } = await waiter(t, ctx);
  const msg = { ...answerMessage(q), kind: 'withdrawal', body: { reason: 'asker-gone' } };
  assert.equal((await ctx.client.request('withdraw', { message: msg })).error.code, 'INVALID_MESSAGE');
});

for (const [name, data] of [
  ['unfinished ASCII', 'x'.repeat(1_179_648 + 1)],
  ['complete ASCII', 'x'.repeat(1024 * 1024 + 1) + '\n'],
  ['unfinished Unicode', '界'.repeat(400000)],
  ['complete Unicode', '界'.repeat(350000) + '\n'],
]) {
  test(`an oversized ${name} request closes before dispatch`, { timeout: 10000 }, async (t) => {
    const { socketPath } = await setup(t);
    const raw = net.createConnection(socketPath); t.after(() => raw.destroy());
    raw.on('error', () => {});
    await new Promise((r) => raw.once('connect', r));
    let replies = ''; raw.on('data', (d) => { replies += d; });
    const closed = new Promise((r) => raw.once('close', r));
    raw.write(data); await closed;
    assert.equal(replies, '');
  });
}

// The two request-line caps are written as numbers because docs/questions.md fixes them.
test('the reply cap is 1,179,648 bytes', async () => {
  const { LINE_LIMIT, REPLY_LINE_LIMIT } = await import('../../src/serve/lines.js');
  assert.deepEqual([LINE_LIMIT, REPLY_LINE_LIMIT], [1_048_576, 1_179_648]);
});
// Trailing spaces bring a line to an exact size and leave the parsed request unchanged.
const padded = (text, bytes) => `${text}${' '.repeat(bytes - Buffer.byteLength(text))}\n`;
const requestLine = (op, fields, bytes) => padded(JSON.stringify({ reqId: 1, op, ...fields }), bytes);
// Sends raw bytes on a new connection and settles on its first reply line, or null when it closes without one.
async function firstReply(t, socketPath, data) {
  const raw = net.createConnection(socketPath); t.after(() => raw.destroy());
  raw.on('error', () => {});
  return new Promise((resolve) => {
    let replies = '';
    raw.on('data', (d) => { replies += d; if (replies.includes('\n')) resolve(JSON.parse(replies.slice(0, replies.indexOf('\n')))); });
    raw.once('close', () => resolve(replies === '' ? null : { partial: replies }));
    raw.write(data);
  });
}
async function pendingQuestion(ctx) {
  const now = Date.now(), q = questionMessage({ createdAt: now, body: { expiresAt: now + 3_600_000 } });
  const asked = await ctx.client.request('ask', { message: q, waiter: HANDLE, handback: true });
  assert.deepEqual([asked.ok, asked.entry?.state], [true, 'pending']);
  return q;
}
for (const [kind, article, message, state] of [['answer', 'an', answerMessage, 'answered'], ['defer', 'a', deferMessage, 'released']]) {
  test(`${article} ${kind} line at the reply cap is accepted`, { timeout: 10000 }, async (t) => {
    const ctx = await setup(t), q = await pendingQuestion(ctx);
    const reply = await firstReply(t, ctx.socketPath, requestLine(kind, { message: message(q) }, 1_179_648));
    assert.deepEqual([reply?.reqId, reply?.ok, reply?.entry?.id], [1, true, q.id]);
    assert.equal(ctx.inbox.get(q.id).state, state);
  });
  test(`${article} ${kind} line one byte over the reply cap closes without a reply`, { timeout: 10000 }, async (t) => {
    const ctx = await setup(t), q = await pendingQuestion(ctx);
    assert.equal(await firstReply(t, ctx.socketPath, requestLine(kind, { message: message(q) }, 1_179_648 + 1)), null);
    await ctx.inbox.idle();
    assert.equal(ctx.inbox.get(q.id).state, 'pending');
  });
}
for (const [name, bytes, accepted] of [
  ['an ask line at the request cap is accepted', 1_048_576, true],
  ['an ask line between the caps closes without a reply or an entry', 1_048_577, false],
]) {
  test(name, { timeout: 10000 }, async (t) => {
    const ctx = await setup(t), now = Date.now();
    const q = questionMessage({ createdAt: now, body: { native: null, expiresAt: now + 3_600_000 } });
    const reply = await firstReply(t, ctx.socketPath, requestLine('ask', { message: q, waiter: null, handback: false }, bytes));
    assert.equal(reply?.ok ?? null, accepted ? true : null);
    const later = await connectSocket(ctx.socketPath); t.after(() => later.close());
    assert.deepEqual((await later.request('list')).entries.map((e) => e.id), accepted ? [q.id] : []);
  });
}
for (const [name, data] of [
  ['an unknown operation between the caps closes without a reply', requestLine('fly', {}, 1_048_577)],
  ['an unparseable line between the caps closes without a reply', padded('{"reqId":1,"op":"answer"', 1_048_577)],
  ['a blank line between the caps closes the connection', padded('', 1_048_577)],
]) {
  test(name, { timeout: 10000 }, async (t) => {
    const { socketPath } = await setup(t);
    assert.equal(await firstReply(t, socketPath, data), null);
  });
}

test('malformed JSON and non-object frames return INVALID_REQUEST and leave the socket usable', async (t) => {
  const { socketPath } = await setup(t);
  const raw = net.createConnection(socketPath); t.after(() => raw.destroy());
  await new Promise((r) => raw.once('connect', r));
  for (const frame of ['nope', 'null', '123', '[]']) {
    const response = new Promise((r) => raw.once('data', (d) => r(JSON.parse(d))));
    raw.write(`${frame}\n`);
    const reply = await response;
    assert.deepEqual([reply.reqId, reply.ok, reply.error.code], [null, false, 'INVALID_REQUEST'], frame);
  }
  const response = new Promise((r) => raw.once('data', (d) => r(JSON.parse(d))));
  raw.write('{"reqId":1,"op":"presence.get"}\n');
  assert.equal((await response).ok, true);
});

test('socket get reads a single entry without a snapshot', async (t) => {
  const { client, inbox } = await setup(t), notice = noticeMessage();
  assert.equal((await client.request('notify', { message: notice })).ok, true);
  t.mock.method(inbox, 'snapshot', () => { throw new Error('snapshot unavailable'); });
  const reply = await client.request('get', { id: notice.id });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.entry.id, notice.id);
});

test('socket withdrawal persists the complete normalized envelope', async (t) => {
  const ctx = await setup(t), { q } = await waiter(t, ctx);
  const message = withdrawalMessage(q);
  const response = await ctx.client.request('withdraw', { message: { ...message, raw: 'not retained' } });
  assert.equal(response.ok, true);
  assert.deepEqual(response.entry.messages, [{ at: response.entry.updatedAt, message }]);
});

test('concurrent watch requests reserve one listener before registration', async (t) => {
  const ctx = await setup(t), baseline = ctx.inbox.subscribers();
  const result = await Promise.all([ctx.client.request('watch'), ctx.client.request('watch')]);
  assert.equal(result.filter((r) => r.ok).length, 1);
  assert.equal(result.find((r) => !r.ok).error.code, 'INVALID_REQUEST');
  assert.equal(ctx.inbox.subscribers(), baseline + 1);
});

test('client get waits for a supersession to finish committing', async (t) => {
  let pause = false, release, reached;
  t.after(() => release?.());
  const io = { ...fs, rename: async (from, to) => {
    const result = await fs.rename(from, to);
    if (pause && to.endsWith('.json')) { pause = false; reached(); await new Promise((r) => { release = r; }); }
    return result;
  } };
  const ctx = await setup(t, { io }), { q } = await waiter(t, ctx);
  const replacement = questionMessage({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3600000, supersedes: q.id } });
  const hit = new Promise((r) => { reached = r; }); pause = true;
  const replacing = ctx.client.request('ask', { message: replacement, waiter: HANDLE, handback: false });
  await hit;
  let resolved = false;
  const read = nextCall(ctx.inbox, 'fetch');
  const reading = ctx.client.request('get', { id: q.id }).then((r) => { resolved = true; return r; });
  try {
    const { result } = await read; // the get has reached the inbox, behind the half-committed supersession
    assert.equal(await settledYet(result), false); assert.equal(resolved, false);
  } finally { release(); }
  await replacing;
  assert.equal((await reading).entry.state, 'withdrawn');
});

test('the real client receives a valid entry and list larger than the request cap', async (t) => {
  const ctx = await setup(t);
  const q = questionMessage({ createdAt: Date.now(), context: { project: '界'.repeat(220000), taskId: null, cwd: null },
    body: { expiresAt: Date.now() + 3600000 } });
  assert.equal((await ctx.client.request('ask', { message: q, waiter: HANDLE, handback: false })).ok, true);
  const a = answerMessage(q);
  assert.equal((await ctx.client.request('answer', { message: a })).entry.state, 'answered');
  const entry = (await ctx.client.request('get', { id: q.id })).entry;
  assert.ok(Buffer.byteLength(JSON.stringify(entry)) > 1024 * 1024);
  assert.deepEqual(entry.messages[0].message, a);
  const list = await ctx.client.request('list');
  assert.deepEqual(list.entries, [entry]);
});


test('closing the socket service waits for queued writes without withdrawing live routes', async (t) => {
  let pause = false, release, reached;
  t.after(() => release?.());
  const io = { ...fs, rename: async (from, to) => {
    if (pause && to.endsWith('.json')) { pause = false; reached(); await new Promise((r) => { release = r; }); }
    return fs.rename(from, to);
  } };
  const p = await tempState(t), socketPath = join(p.stateDir, 'serve.sock');
  const { inbox } = await openInbox({ stateDir: p.stateDir, io, expectAnswers }); await inbox.setPresence('away');
  const server = await serveSocket({ inbox, socketPath, processOps: createProcessOps(), log: () => {} });
  t.after(() => server.close());
  const client = await connectSocket(socketPath); t.after(() => client.close());
  const q = questionMessage({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3600000 } });
  const hit = new Promise((r) => { reached = r; }); pause = true;
  const asking = client.request('ask', { message: q, handback: false, waiter: HANDLE }).catch((e) => e.code);
  await hit;
  let closed = false; const closing = server.close().then(() => { closed = true; });
  try { await client.closed; await turn(); await turn(); assert.equal(closed, false); } // close has dropped the client, and still waits for the write
  finally { release(); }
  await closing; await asking;
  assert.equal(inbox.get(q.id).state, 'pending');
});

test('a conflicting ask disconnected while queued cannot withdraw the original route', async (t) => {
  let pause = false, release, reached;
  t.after(() => release?.());
  const io = { ...fs, rename: async (from, to) => {
    if (pause && to.endsWith('.json')) { pause = false; reached(); await new Promise((r) => { release = r; }); }
    return fs.rename(from, to);
  } };
  const ctx = await setup(t, { io }), { q, w } = await waiter(t, ctx), conflicting = await closable(t, ctx);
  const hit = new Promise((r) => { reached = r; }); pause = true;
  const writing = ctx.client.request('presence.set', { mode: 'away' }); await hit;
  const queued = nextCall(ctx.inbox, 'ask', (message) => message.id === q.id);
  const asking = conflicting.conn.request('ask', { message: { ...q, context: { ...q.context, project: 'conflict' } }, waiter: HANDLE, handback: false })
    .catch((error) => error.code);
  try { await queued; await conflicting.close(); } finally { release(); } // the conflict is queued, then its connection is seen to close
  await writing; await ctx.inbox.idle();
  assert.equal(await asking, 'SERVE_UNAVAILABLE');
  assert.equal(ctx.inbox.get(q.id).state, 'pending');
  await ctx.client.request('answer', { message: answerMessage(q) });
  assert.equal((await w.next((m) => m.type === 'state' && m.entry.state === 'answered')).entry.id, q.id);
});

test('the accepted waiter keeps state delivery while a conflicting ask is queued', async (t) => {
  let pause = false, release, reached;
  t.after(() => release?.());
  const io = { ...fs, rename: async (from, to) => {
    if (pause && to.endsWith('.json')) { pause = false; reached(); await new Promise((r) => { release = r; }); }
    return fs.rename(from, to);
  } };
  const ctx = await setup(t, { io }), { q, w } = await waiter(t, ctx);
  const hit = new Promise((r) => { reached = r; }); pause = true;
  const answering = ctx.client.request('answer', { message: answerMessage(q) }); await hit;
  const queued = nextCall(ctx.inbox, 'ask', (message) => message.id === q.id);
  const conflicting = ctx.client.request('ask', { message: { ...q, context: { ...q.context, project: 'conflict' } }, waiter: HANDLE, handback: false });
  try { await queued; } finally { release(); } // the conflicting ask waits behind the paused answer
  await answering; assert.equal((await conflicting).error.code, 'ID_CONFLICT');
  assert.equal((await w.next((m) => m.type === 'state' && m.entry.state === 'answered', 500)).entry.id, q.id);
});

test('a new ask disconnected while queued loses its route only after acceptance', async (t) => {
  let pause = false, release, reached;
  t.after(() => release?.());
  const io = { ...fs, rename: async (from, to) => {
    if (pause && to.endsWith('.json')) { pause = false; reached(); await new Promise((r) => { release = r; }); }
    return fs.rename(from, to);
  } };
  const ctx = await setup(t, { io }), asker = await closable(t, ctx);
  const q = questionMessage({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3600000 } });
  const hit = new Promise((r) => { reached = r; }); pause = true;
  const writing = ctx.client.request('presence.set', { mode: 'away' }); await hit;
  const queued = nextCall(ctx.inbox, 'ask', (message) => message.id === q.id);
  const asking = asker.conn.request('ask', { message: q, waiter: HANDLE, handback: false }).catch((error) => error.code);
  try { await queued; await asker.close(); } finally { release(); } // the ask is queued, then its connection is seen to close
  await writing; await ctx.inbox.idle();
  assert.equal(await asking, 'SERVE_UNAVAILABLE');
  const entry = (await ctx.client.request('get', { id: q.id })).entry;
  assert.equal(entry.state, 'withdrawn');
  assert.equal(entry.log.filter((r) => r.cause === 'asker-gone').length, 1);
});

test('confirm rejects a raw or non-string answer map without changing the handed entry', async (t) => {
  const ctx = await setup(t), { q, w } = await waiter(t, ctx);
  await ctx.client.request('answer', { message: answerMessage(q) }); w.send('handed');
  await w.next((m) => m.op === 'handed');
  for (const observed of [[], { 'Which shape?': { raw: 'payload' } }]) {
    const result = await ctx.client.request('confirm', { harness: 'claude-code', callId: 'toolu_1', observed });
    assert.equal(result.error.code, 'INVALID_MESSAGE');
  }
  assert.equal((await ctx.client.request('get', { id: q.id })).entry.state, 'handed');
});

for (const status of ['alive', 'unknown', 'dead']) {
  test(`startup recheck preserves ${status} evidence unless death is confirmed`, async (t) => {
    const p = await tempState(t), socketPath = join(p.stateDir, 'serve.sock');
    const { inbox } = await openInbox({ stateDir: p.stateDir, expectAnswers }); await inbox.setPresence('away');
    const q = questionMessage({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3600000 } });
    await inbox.ask(q, { handback: false, waiter: HANDLE });
    let probed; const probing = new Promise((resolve) => { probed = resolve; });
    const server = await serveSocket({ inbox, socketPath, processOps: { probe: () => { probed(); return { status }; } }, reattachMs: 10, log: () => {} });
    t.after(() => server.close());
    await probing; await inbox.idle(); // the recheck has probed the waiter, and any withdrawal it queued is written
    assert.equal(inbox.get(q.id).state, status === 'dead' ? 'withdrawn' : 'pending');
  });
}

test('service refuses a non-socket path without deleting it or retaining a subscriber', async (t) => {
  const p = await tempState(t), socketPath = join(p.stateDir, 'serve.sock');
  const { inbox } = await openInbox({ stateDir: p.stateDir, expectAnswers });
  await fs.writeFile(socketPath, 'keep', { mode: 0o600 });
  await assert.rejects(serveSocket({ inbox, socketPath, processOps: createProcessOps(), log: () => {} }), { code: 'IO_ERROR' });
  assert.equal(await fs.readFile(socketPath, 'utf8'), 'keep');
  assert.equal(inbox.subscribers(), 0);
});


test('each socket message operation rejects a valid envelope of the wrong kind', async (t) => {
  const { client, inbox } = await setup(t), q = questionMessage();
  for (const [op, message] of [
    ['ask', noticeMessage()], ['notify', q], ['answer', q],
    ['defer', answerMessage(q)], ['withdraw', deferMessage(q)],
  ]) {
    const result = await client.request(op, { message, waiter: HANDLE, handback: false });
    assert.equal(result.error.code, 'INVALID_MESSAGE', op);
  }
  assert.equal(inbox.seq(), 0);
});

test('a different waiter cannot take an identical replay or the original route liveness', async (t) => {
  const ctx = await setup(t);
  const q = questionMessage({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3600000 } });
  await ctx.client.request('ask', { message: q, waiter: HANDLE, handback: false });
  const a = [], b = []; ctx.client.onPush((m) => a.push(m));
  const other = await closable(t, ctx); other.conn.onPush((m) => b.push(m));
  const conflict = await other.conn.request('ask', { message: { ...q, context: { ...q.context, project: 'conflict' } }, waiter: OTHER_HANDLE, handback: false });
  assert.equal(conflict.error.code, 'ID_CONFLICT');
  const replay = await other.conn.request('ask', { message: q, waiter: OTHER_HANDLE, handback: false });
  assert.equal(replay.error?.code, 'NOT_WAITER');
  assert.deepEqual(replay.entry.route.waiter, HANDLE);
  await other.conn.request('answer', { message: answerMessage(q) });
  assert.ok(a.some((m) => m.type === 'state' && m.entry.state === 'answered'));
  assert.equal(b.filter((m) => m.type === 'state').length, 0);
  await other.close(); await ctx.inbox.idle(); // the service has handled other's close
  assert.equal((await ctx.client.request('get', { id: q.id })).entry.state, 'answered');
  ctx.client.close(); await ctx.client.closed;
  await until(() => ctx.inbox.get(q.id).state !== 'answered', { what: 'the service to handle the waiter close' });
  assert.equal(ctx.inbox.get(q.id).state, 'undeliverable');
});

for (const initial of ['pending', 'answered']) {
  test(`startup recovery still probes a dead ${initial} waiter after a queued conflict spans grace`, async (t) => {
    let pause = false, release, reached;
    t.after(() => release?.());
    const io = { ...fs, rename: async (from, to) => {
      if (pause && to.endsWith('.json')) { pause = false; reached(); await new Promise((r) => { release = r; }); }
      return fs.rename(from, to);
    } };
    const p = await tempState(t), socketPath = join(p.stateDir, 'serve.sock');
    const { inbox } = await openInbox({ stateDir: p.stateDir, expectAnswers, io }); await inbox.setPresence('away');
    const q = questionMessage({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3600000 } });
    await inbox.ask(q, { waiter: HANDLE, handback: false });
    if (initial === 'answered') await inbox.answer(q.id, answerMessage(q));
    const probes = [], recheck = nextCall(inbox, 'snapshot', (selection) => selection?.states !== undefined);
    const server = await serveSocket({ inbox, socketPath, processOps: { probe: (handle) => { probes.push(handle); return { status: 'dead' }; } }, reattachMs: 40, log: () => {} });
    t.after(() => server.close());
    const client = await connectSocket(socketPath); t.after(() => client.close());
    const hit = new Promise((r) => { reached = r; }); pause = true;
    const writing = client.request('presence.set', { mode: 'away' }); await hit;
    const queued = nextCall(inbox, 'ask');
    const conflict = client.request('ask', { message: { ...q, context: { ...q.context, project: 'conflict' } }, waiter: OTHER_HANDLE, handback: false });
    try { await queued; await recheck; } finally { release(); } // the conflict and the grace recheck both wait behind the paused write
    await writing; assert.equal((await conflict).error.code, 'ID_CONFLICT');
    await until(() => probes.length > 0, { what: 'the recheck to probe the waiter' }); await inbox.idle();
    assert.deepEqual(probes, [HANDLE]);
    const entry = (await client.request('get', { id: q.id })).entry;
    assert.equal(entry.state, initial === 'pending' ? 'withdrawn' : 'undeliverable');
    assert.equal(entry.log.filter((row) => row.cause === 'asker-gone').length, 1);
  });
}

for (const after of [false, true]) {
  test(`same-handle reattachment queued ${after ? 'after' : 'before'} the grace snapshot preserves delivery and ownership`, async (t) => {
    let pause = false, release, reached;
    t.after(() => release?.());
    const io = { ...fs, rename: async (from, to) => {
      if (pause && to.endsWith('.json')) { pause = false; reached(); await new Promise((r) => { release = r; }); }
      return fs.rename(from, to);
    } };
    const p = await tempState(t), socketPath = join(p.stateDir, 'serve.sock');
    const { inbox } = await openInbox({ stateDir: p.stateDir, expectAnswers, io }); await inbox.setPresence('away');
    const q = questionMessage({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3600000 } });
    await inbox.ask(q, { waiter: HANDLE, handback: false });
    let probes = 0;
    const recheck = nextCall(inbox, 'snapshot', (selection) => selection?.states !== undefined);
    const server = await serveSocket({ inbox, socketPath, processOps: { probe: () => { probes++; return { status: 'alive' }; } }, reattachMs: 40, log: () => {} });
    t.after(() => server.close());
    const client = await connectSocket(socketPath); t.after(() => client.close());
    const hit = new Promise((r) => { reached = r; }); pause = true;
    const writing = client.request('presence.set', { mode: 'away' }); await hit;
    let attaching;
    const attach = () => { const queued = nextCall(inbox, 'ask'); attaching = client.request('ask', { message: q, waiter: HANDLE, handback: false }); return queued; };
    try {
      if (!after) await attach();
      await recheck; // the grace recheck waits behind the paused write
      if (after) await attach();
    } finally { release(); }
    await writing; assert.equal((await attaching).ok, true);
    await inbox.idle(); assert.equal(probes, 0); // the recheck has finished, having found the reattached waiter
    const pushes = []; client.onPush((m) => pushes.push(m));
    await client.request('answer', { message: answerMessage(q) });
    assert.ok(pushes.some((m) => m.type === 'state' && m.entry.state === 'answered'));
    client.close(); await client.closed;
    await until(() => inbox.get(q.id).state !== 'answered', { what: 'the service to handle the waiter close' });
    assert.equal(inbox.get(q.id).state, 'undeliverable');
  });
}

test('shutdown suppresses recovery blocked behind an inbox write and waits for cleanup', async (t) => {
  let pause = false, release, reached;
  t.after(() => release?.());
  const io = { ...fs, rename: async (from, to) => {
    if (pause && to.endsWith('.json')) { pause = false; reached(); await new Promise((r) => { release = r; }); }
    return fs.rename(from, to);
  } };
  const p = await tempState(t), socketPath = join(p.stateDir, 'serve.sock');
  const { inbox } = await openInbox({ stateDir: p.stateDir, expectAnswers, io }); await inbox.setPresence('away');
  const q = questionMessage({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3600000 } });
  await inbox.ask(q, { waiter: HANDLE, handback: false });
  let probes = 0;
  const recheck = nextCall(inbox, 'snapshot', (selection) => selection?.states !== undefined);
  const server = await serveSocket({ inbox, socketPath, processOps: { probe: () => { probes++; return { status: 'dead' }; } }, reattachMs: 40, log: () => {} });
  t.after(() => server.close());
  const client = await connectSocket(socketPath); t.after(() => client.close());
  const hit = new Promise((r) => { reached = r; }); pause = true;
  const writing = client.request('presence.set', { mode: 'away' }).catch((error) => error.code); await hit;
  await recheck; // the recovery recheck waits behind the paused write
  let closed = false; const closing = server.close().then(() => { closed = true; });
  try { await client.closed; await turn(); await turn(); assert.equal(closed, false); } finally { release(); } // close has dropped the client, and still waits for the recheck
  await closing; await writing; await inbox.idle();
  assert.equal(probes, 0); assert.equal(inbox.get(q.id).state, 'pending');
});

test('detached ask has no owner and survives socket close and restart', async (t) => {
  const ctx = await setup(t), { conn, close } = await closable(t, ctx);
  await ctx.inbox.setPresence('here');
  const now = Date.now(), q = questionMessage({ createdAt: now, body: { native: null, expiresAt: now + 604800000 } });
  const pushes = []; conn.onPush((e) => { if (e.entry?.id === q.id) pushes.push(e); });
  const spy = t.mock.method(ctx.inbox, 'askerGone');
  assert.equal((await conn.request('ask', { message: q, handback: false, waiter: null })).ok, true);
  await close(); await ctx.inbox.idle();
  assert.equal(ctx.inbox.get(q.id).state, 'pending');
  assert.ok(spy.mock.calls.every((c) => c.arguments[0] !== q.id));
  assert.deepEqual(pushes, []);
  await ctx.server.close();
  const { inbox } = await openInbox({ stateDir: ctx.p.stateDir, expectAnswers });
  // A native sentinel after the detached row proves the restart recheck passed it.
  const sentinel = questionMessage({ createdAt: Date.now() });
  await inbox.setPresence('away'); await inbox.ask(sentinel, { handback: false, waiter: HANDLE });
  const probed = Promise.withResolvers(), handles = [];
  const server = await serveSocket({ inbox, socketPath: ctx.socketPath, reattachMs: 1, log: () => {},
    processOps: { ...createProcessOps(), probe: (handle) => { handles.push(handle); probed.resolve(); return { status: 'alive' }; } } });
  t.after(() => server.close()); await probed.promise;
  assert.deepEqual(handles, [HANDLE]);
  const client = await connectSocket(ctx.socketPath); t.after(() => client.close());
  const answer = answerMessage(q);
  assert.equal((await client.request('answer', { message: answer })).ok, true);
  const taken = await client.request('take', { id: q.id });
  assert.equal(taken.ok, true, JSON.stringify(taken));
  assert.deepEqual([taken.entry.state, taken.entry.handedAt], ['consumed', null]);
  assert.deepEqual(taken.entry.answer, answer);
  assert.deepEqual((await client.request('take', { id: q.id })).entry, taken.entry);
});
test('detached collision cannot steal a native waiter', async (t) => {
  const ctx = await setup(t), { conn } = await closable(t, ctx);
  const now = Date.now(), q = questionMessage({ createdAt: now, body: { expiresAt: now + 3600000 } });
  assert.equal((await conn.request('ask', { message: q, handback: false, waiter: HANDLE })).ok, true);
  const detached = { ...q, body: { ...q.body, native: null } };
  const collision = await ctx.client.request('ask', { message: detached, handback: false, waiter: null });
  assert.equal(collision.error.code, 'ID_CONFLICT');
  for (const route of [{ handback: true, waiter: null }, { handback: false, waiter: HANDLE }, { handback: false }]) {
    const r = await ctx.client.request('ask', { message: detached, ...route });
    assert.equal(r.error.code, 'INVALID_MESSAGE');
  }
  const arrived = Promise.withResolvers();
  conn.onPush((e) => { if (e.entry?.id === q.id && e.entry.state === 'answered') arrived.resolve(e.entry); });
  await ctx.client.request('answer', { message: answerMessage(q) });
  assert.equal((await arrived.promise).id, q.id);
});
test('socket take validates ids and route states and publishes consumption', async (t) => {
  const { client, inbox } = await setup(t), now = Date.now();
  for (const id of [undefined, '../entry', 1]) assert.equal((await client.request('take', { id })).error.code, 'INVALID_MESSAGE');
  assert.equal((await client.request('take', { id: questionMessage().id })).error.code, 'NOT_FOUND');
  const notice = noticeMessage({ createdAt: now });
  await client.request('notify', { message: notice });
  assert.equal((await client.request('take', { id: notice.id })).error.code, 'NOT_A_QUESTION');
  const native = questionMessage({ createdAt: now });
  await inbox.ask(native, { handback: false, waiter: HANDLE });
  assert.equal((await client.request('take', { id: native.id })).error.code, 'UNSUPPORTED_ROUTE');
  const q = questionMessage({ createdAt: now, body: { native: null, expiresAt: now + 3600000 } });
  assert.equal((await client.request('ask', { message: q, waiter: null, handback: false })).ok, true);
  assert.equal((await client.request('take', { id: q.id })).error.code, 'NOT_ANSWERED');
  const watched = Promise.withResolvers();
  client.onPush((e) => { if (e.entry?.id === q.id && e.entry.state === 'consumed') watched.resolve(e.entry); });
  await client.request('watch', { since: inbox.seq() });
  await client.request('answer', { message: answerMessage(q) });
  const taken = await client.request('take', { id: q.id });
  assert.equal(taken.ok, true); assert.deepEqual(await watched.promise, taken.entry);
  for (const [state, code] of [['withdrawn', 'WITHDRAWN'], ['expired', 'EXPIRED']]) {
    const closed = questionMessage({ createdAt: now, body: { native: null, expiresAt: state === 'expired' ? now : now + 3600000 } });
    await client.request('ask', { message: closed, waiter: null, handback: false });
    if (state === 'withdrawn') await client.request('withdraw', { message: withdrawalMessage(closed) });
    assert.equal((await client.request('take', { id: closed.id })).error.code, code);
  }
});

test('addressed socket watches and mutations stay bound across mixed traffic and collisions', async (t) => {
  const now = Date.now();
  const { q, sender, recipient } = addressedQuestion({ createdAt: now, body: { expiresAt: now + 60_000 } });
  const third = { agentId: 'claude-code:third', process: { ...HANDLE, pid: 4444 } };
  const { client, socketPath } = await setup(t, {
    addressedAdmission: true, readAgents: async () => addressedRegistry(sender, recipient, third),
    processOps: { probe: () => ({ status: 'alive' }) },
  });
  const ordinary = await connectSocket(socketPath), addressed = await connectSocket(socketPath);
  t.after(() => { ordinary.close(); addressed.close(); });
  const publicPushes = [], privatePushes = [];
  ordinary.onPush((e) => publicPushes.push(e));
  addressed.onPush((e) => privatePushes.push(e));
  assert.equal((await ordinary.request('watch', { since: 0 })).ok, true);
  assert.equal((await client.request('agent.submit', { actor: sender, recipient, message: q })).ok, true);
  assert.equal((await addressed.request('agent.watch', { actor: recipient, since: 0 })).ok, true);
  assert.deepEqual(privatePushes.map((e) => [e.type, e.entry.id]), [['agent.entry', q.id]]);

  const m = addressedAnswer(q);
  const hidden = [
    ['get', { id: q.id }], ['seen', { id: q.id }], ['handed', { id: q.id, waiter: HANDLE }],
    ['take', { id: q.id }], ['answer', { message: { ...m, body: { ...m.body, artifactRevision: 'stale' } } }],
    ['defer', { message: deferMessage(q) }], ['withdraw', { message: withdrawalMessage(q) }],
  ];
  for (const [op, fields] of hidden) {
    const response = await client.request(op, fields);
    assert.deepEqual([response.ok, response.error.code, response.entry], [false, 'NOT_FOUND', null], op);
    assert.ok(!Object.hasOwn(response, 'answer') && !Object.hasOwn(response, 'revision'), op);
  }
  const native = questionMessage({ id: q.id, createdAt: now, body: { expiresAt: now + 60_000 } });
  const notice = { ...noticeMessage(), id: q.id, correlationId: q.id };
  for (const [op, fields] of [
    ['ask', { message: native, waiter: HANDLE, handback: false }], ['notify', { message: notice }],
  ]) {
    const reply = await client.request(op, fields);
    assert.deepEqual([reply.ok, reply.error.code, reply.entry], [false, 'ID_CONFLICT', null], op);
  }
  const replacement = questionMessage({ createdAt: now, body: { expiresAt: now + 60_000, supersedes: q.id } });
  const supersede = await client.request('ask', { message: replacement, waiter: HANDLE, handback: false });
  assert.deepEqual([supersede.error.code, supersede.entry], ['NOT_SUPERSEDABLE', null]);
  assert.deepEqual((await client.request('list', { since: 0 })).entries, []);
  assert.equal((await client.request('agent.get', { actor: third, id: q.id })).error.code, 'NOT_FOUND');
  assert.equal((await client.request('agent.receive', { actor: { kind: 'local-user' }, id: q.id, revision: 'r1' })).error.code, 'INVALID_INPUT');
  assert.equal((await client.request('agent.answer', { actor: recipient, message: m })).entry.state, 'answered');
  assert.equal((await client.request('agent.take', { actor: sender, id: q.id })).entry.state, 'consumed');
  await Promise.all([ordinary.request('presence.get'), addressed.request('presence.get')]);
  assert.deepEqual(publicPushes, []);
  assert.deepEqual(privatePushes.map((e) => e.entry.state), ['pending', 'answered', 'consumed']);
});

test('an addressed watch cannot read new entries after that process changes session ID', async (t) => {
  const now = Date.now();
  const { q, sender, recipient } = addressedQuestion({ createdAt: now, body: { expiresAt: now + 60_000 } });
  let registry = addressedRegistry(sender, recipient);
  const { client, socketPath, inbox } = await setup(t, { addressedAdmission: true,
    readAgents: async () => registry, processOps: { probe: () => ({ status: 'alive' }) } });
  await client.request('agent.submit', { actor: sender, recipient, message: q });
  const watcher = await connectSocket(socketPath);
  t.after(() => watcher.close());
  const pushes = [];
  watcher.onPush((event) => pushes.push(event));
  assert.equal((await watcher.request('agent.watch', { actor: recipient, since: 0 })).ok, true);
  assert.equal(pushes.length, 1);
  registry = addressedRegistry(sender, { ...recipient, agentId: 'claude-code:new-session' });
  const closed = Promise.race([watcher.closed.then(() => true), new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 500);
    t.after(() => clearTimeout(timer));
  })]);
  await inbox.addressed.withdraw(sender, q.id);
  assert.equal(await closed, true);
  assert.deepEqual(pushes.map((e) => e.entry.state), ['pending']);
});

test('a stalled addressed submit preserves its socket order and leaves other sockets free', async (t) => {
  const now = Date.now();
  const { q, sender, recipient } = addressedQuestion({ createdAt: now, body: { expiresAt: now + 60_000 } });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const { client, socketPath } = await setup(t, { addressedAdmission: true,
    readAgents: async () => { started.resolve(); await release.promise; return addressedRegistry(sender, recipient); },
    processOps: { probe: () => ({ status: 'alive' }) },
  });
  const other = await connectSocket(socketPath);
  t.after(() => other.close());
  const submit = client.request('agent.submit', { actor: sender, recipient, message: q });
  const receive = client.request('agent.receive', { actor: recipient, id: q.id, revision: 'r1' });
  const status = client.request('agent.status', { actor: sender, id: q.id });
  await started.promise;
  try {
    let snapshot;
    other.request('list').then(reply => { snapshot = reply; });
    await until(() => snapshot, { timeoutMs: 1500, what: 'a public list during the stalled lookup' });
    assert.equal(snapshot.ok, true);
  } finally { release.resolve(); }
  assert.equal((await submit).ok, true);
  assert.equal((await receive).ok, true);
  assert.ok((await status).entry.route.addressed.receivedAt);
});

test('quiet-host enter and leave take exact fields and round-trip over the socket', async (t) => {
  const quietHost = { host: HANDLE.host, readRegistry: async () => null, verify: async () => null };
  const { client } = await setup(t, { quietHost });
  const launcher = createProcessOps().handleOf(process.pid);
  const id = '2b4c7f0e-8a1d-4c55-9e3a-6f1b2d3c4e5f', label = 'band attempt worker 1';
  const extra = await client.request('quiet-host.enter', { id, launcher, label, actor: { kind: 'local-user' } });
  assert.deepEqual([extra.ok, extra.error.code], [false, 'INVALID_REQUEST']);
  assert.equal((await client.request('quiet-host.leave', { id, label })).error.code, 'INVALID_REQUEST');
  const { reqId, ...admitted } = await client.request('quiet-host.enter', { id, launcher, label });
  assert.deepEqual(admitted, { ok: true, outcome: 'admitted', id });
  const left = await client.request('quiet-host.leave', { id });
  assert.deepEqual([left.ok, left.state, left.end], [true, 'ended', 'left']);
  assert.equal((await client.request('quiet-host.leave', { id: '9d8e7f6a-5b4c-4d3e-8f2a-1b0c9d8e7f6a' })).error.code, 'NOT_FOUND');
});
test('hello chooses the highest supported version', async (t) => {
  const { client } = await setup(t);
  const { version } = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  for (const protocols of [[1], [1, 2]]) {
    const { reqId, ...reply } = await client.request('hello', { protocols });
    assert.deepEqual(reply, { ok: true, protocol: 1, schema: 1, relay: version }, JSON.stringify(protocols));
  }
});
// An entry key marks a refusal by the inbox; a version mismatch and a malformed hello are request errors.
test('hello refuses an unsupported version without an entry key', async (t) => {
  const { client } = await setup(t);
  const reply = await client.request('hello', { protocols: [2] });
  assert.deepEqual([reply.ok, reply.error.code, reply.supported], [false, 'UNSUPPORTED_PROTOCOL', [1]]);
  assert.equal(Object.hasOwn(reply, 'entry'), false);
});
test('a malformed hello is INVALID_REQUEST', async (t) => {
  const { client } = await setup(t);
  for (const fields of [{}, ...[[], ['1'], [0], [1.5], [-1], [2 ** 53], '1'].map((protocols) => ({ protocols }))]) {
    const reply = await client.request('hello', fields);
    assert.deepEqual([reply.ok, reply.error?.code], [false, 'INVALID_REQUEST'], JSON.stringify(fields));
    assert.deepEqual([Object.hasOwn(reply, 'entry'), Object.hasOwn(reply, 'supported')], [false, false], JSON.stringify(fields));
  }
});
test('hello writes nothing and leaves the connection as it was', async (t) => {
  const ctx = await setup(t), notice = noticeMessage(), root = join(ctx.p.stateDir, 'inbox');
  assert.equal((await ctx.client.request('notify', { message: notice })).ok, true);
  // A rewrite with the same bytes replaces the file, so its inode is part of the comparison.
  const stored = async () => Promise.all([join(root, 'seq'), ...(await fs.readdir(join(root, 'entries'))).sort().map((name) => join(root, 'entries', name))]
    .map(async (path) => [path, (await fs.stat(path)).ino, await fs.readFile(path, 'utf8')]));
  const before = await stored(), subscribers = ctx.inbox.subscribers();
  assert.equal(before.length, 2);
  for (let i = 0; i < 2; i += 1) assert.equal((await ctx.client.request('hello', { protocols: [1] })).ok, true);
  assert.deepEqual(await stored(), before);
  assert.equal(ctx.inbox.subscribers(), subscribers);
  const pushes = []; ctx.client.onPush((m) => pushes.push(m));
  const q = questionMessage({ createdAt: Date.now(), body: { expiresAt: Date.now() + 3_600_000 } });
  const asked = await ctx.client.request('ask', { message: q, waiter: HANDLE, handback: false });
  assert.deepEqual([asked.ok, asked.entry?.state], [true, 'pending']);
  const listed = await ctx.client.request('list');
  assert.deepEqual([listed.seq, listed.entries.map((e) => e.id).sort()], [asked.entry.seq, [notice.id, q.id].sort()]);
  pushes.length = 0;
  const watched = await ctx.client.request('watch', { since: 0 });
  assert.deepEqual([watched.ok, watched.seq], [true, listed.seq]);
  assert.deepEqual(pushes.map((m) => [m.type, m.entry.id]), [['entry', notice.id], ['entry', q.id]]);
});
// relay's own CLI and hook routes ship with the service and never negotiate.
test('operations work without hello', async (t) => {
  const ctx = await setup(t), fresh = await connectSocket(ctx.socketPath); t.after(() => fresh.close());
  const listed = await fresh.request('list');
  assert.deepEqual([listed.ok, listed.entries], [true, []]);
});
