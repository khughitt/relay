import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { main } from '../../bin/relay.js';
import { createProcessOps } from '../../src/index.js';
import { openInbox } from '../../src/serve/inbox.js';
import { serveSocket } from '../../src/serve/socket.js';
import { connectSocket } from '../../src/serve/client.js';
import { expectAnswers } from '../../src/routes/index.js';
import { monotonicMs } from '../../src/identity/addressed.js';
import { addressedNotice, addressedQuestion, addressedRegistry } from '../fixtures/interaction.js';
import { TEST_SEARCH_PATH, tempPaths, writeSubscribers } from '../fixtures/relay-state.js';
import { CWD, hook, payload, published } from '../fixtures/dispatch.js';

// Local release evidence for addressed notices: two disposable bindings on the real service, CLI and hook.
// The recipient is this test process, a Claude Code session the hook resolves as its own supervisor; the
// sender and an outsider are sleepers this test owns. Neither party runs anything the other started.
const LOCAL = { kind: 'local-user' };
const TURN_END = { notices: { boundary: 'turn-end' } }, MID_TURN = { notices: { boundary: 'mid-turn' } };
const ids = (rows) => (rows ?? []).map((row) => row.id);
const detail = (reply) => reply.error?.code ?? reply.json?.error?.detail.split(':')[0] ?? null;

async function world(t) {
  const p = await tempPaths(t);
  const home = join(p.stateDir, 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await symlink(new URL('../../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  const ops = createProcessOps();
  const sleeper = () => { const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); t.after(() => c.kill()); return c; };
  const recipient = { agentId: 'claude-code:sess', process: ops.handleOf(process.pid) };
  const sender = { agentId: 'codex:peer', process: ops.handleOf(/** @type {number} */ (sleeper().pid)) };
  const outsider = { agentId: 'codex:outsider', process: ops.handleOf(/** @type {number} */ (sleeper().pid)) };
  const spare = ops.handleOf(/** @type {number} */ (sleeper().pid));
  /** A further session bound to a sleeper this test can kill. */
  const live = (agentId) => {
    const child = sleeper(), member = { agentId, process: ops.handleOf(/** @type {number} */ (child.pid)) };
    state.registry[agentId] = { ...addressedRegistry(member)[agentId], cwd: CWD, repoRoot: null, remote: null, projectKey: CWD, project: 'fixture', state: 'working', updatedAt: state.now };
    const exit = async () => { const gone = new Promise((resolve) => child.once('exit', resolve)); child.kill(); await gone; };
    return { member, exit };
  };
  const state = { now: Date.now(), registry: addressedRegistry(recipient, sender, outsider) };
  for (const row of Object.values(state.registry)) Object.assign(row, {
    cwd: CWD, repoRoot: null, remote: null, projectKey: CWD, project: 'fixture', state: 'working', updatedAt: state.now,
  });
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 1, agents: state.registry }), { mode: 0o600 });
  const open = async () => (await openInbox({
    stateDir: p.stateDir, expectAnswers, clock: () => state.now, addressedAdmission: true, noticeAdmission: true, broadcastAdmission: true,
    readAgents: async () => state.registry, processOps: ops,
    quietHost: { host: recipient.process.host, readRegistry: async () => ({ generation: 'fixture', revision: 1, agents: state.registry }),
      verify: async (request) => ({ request, authorized: true, configuration: 'fixture' }) },
  })).inbox;
  const socketPath = join(p.stateDir, 'serve.sock');
  /** Serve an inbox where the CLI and hook look for it; returns a stop function. */
  const serve = async (inbox) => {
    const server = await serveSocket({ inbox, socketPath, processOps: ops, reattachMs: 60000, log: () => {} });
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await server.close(); } };
    t.after(close);
    return close;
  };
  const client = async () => { const c = await connectSocket(socketPath); t.after(() => c.close()); return c; };
  const attempt = async (c, fields, actor = recipient) => c.request('agent.attempt', { actor, deadline: monotonicMs() + 5000, ...fields });
  const notice = (patch = {}) => addressedNotice({ createdAt: state.now, to: { kind: 'agent', agentId: recipient.agentId },
    from: { kind: 'agent', agentId: sender.agentId }, ...patch, body: { expiresAt: state.now + 60_000, text: 'PRIVATE_NOTICE', ...patch.body } }).n;
  const question = () => addressedQuestion({ createdAt: state.now, to: { kind: 'agent', agentId: recipient.agentId },
    from: { kind: 'agent', agentId: sender.agentId }, body: { expiresAt: state.now + 60_000 } }).q;
  /** Run `relay addressed ...` as one party, through the real CLI entry point. */
  const cli = async (who, args, input = '') => {
    let stdout = '', stderr = '';
    const sink = (write) => new Writable({ write(buf, _enc, done) { write(String(buf)); done(); } });
    const code = await main(['addressed', ...args, '--json'], {
      env: { HOME: home, RELAY_STATE_DIR: p.stateDir },
      whoami: async () => who === LOCAL ? { status: 'outside', nativeSession: false } : { status: 'resolved', agent: state.registry[who.agentId] },
      stdin: Readable.from([input]), stdout: sink((s) => { stdout += s; }), stderr: sink((s) => { stderr += s; }),
    });
    return { code, stdout, stderr, json: code === 0 ? JSON.parse(stdout) : JSON.parse(stderr) };
  };
  const env = { PATH: searchPath.join(':'), HOME: home, USER: 'fixture', RELAY_STATE_DIR: p.stateDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const presenter = { name: 'addressed', role: 'guard', purpose: 'addressed-delivery', kinds: ['before-tool'], harnesses: ['claude-code'],
    nativeEvents: ['PreToolUse'], argv: ['relay', 'addressed', 'context'], privateFields: [], timeoutMs: 3000 };
  const configure = (mandatory = []) => writeSubscribers(p, [...mandatory, presenter], { searchPath });
  const tool = (body = payload()) => hook(p, { nativeEvent: 'PreToolUse', body, deps: { env, apply: async () => published } });
  const slots = (inbox, id) => { const e = inbox.retained().find((x) => x.id === id); return [e.route.push?.route ?? null, e.route.fallback?.route ?? null]; };
  return { p, state, recipient, sender, outsider, spare, live, ops, open, serve, socketPath, client, attempt, notice, question, cli, configure, tool, slots };
}

test('two disposable bindings exchange send, read, receive and status with no peer-run join', { timeout: 30000 }, async (t) => {
  const { recipient, sender, outsider, open, serve, client, notice, cli } = await world(t);
  const inbox = await open();
  await serve(inbox);
  const n = notice();
  const sent = await cli(sender, ['submit', '--file', '-'], JSON.stringify(n));
  assert.equal(sent.code, 0, sent.stderr);
  assert.deepEqual([sent.json.entry.state, sent.json.entry.route.recipient], ['pending', recipient]);
  // A duplicate submit returns the saved entry; the same ID with different content is a conflict.
  const again = await cli(sender, ['submit', '--file', '-'], JSON.stringify(n));
  assert.deepEqual([again.code, again.json.entry.seq], [0, sent.json.entry.seq]);
  assert.equal(detail(await cli(sender, ['submit', '--file', '-'], JSON.stringify({ ...n, body: { ...n.body, text: 'changed' } }))), 'ID_CONFLICT');
  // Consumers stay isolated: the human inbox and a third session see nothing.
  const human = await client();
  assert.deepEqual((await human.request('list', { since: 0 })).entries, []);
  assert.equal(await inbox.fetch(n.id), null);
  assert.equal(detail(await cli(outsider, ['get', n.id])), 'NOT_FOUND');
  assert.deepEqual((await cli(recipient, ['list'])).json.entries.map((e) => e.id), [n.id]);
  const read = await cli(recipient, ['get', n.id]);
  assert.deepEqual([read.json.entry.notice.body.text, read.json.entry.route.receivedAt], ['PRIVATE_NOTICE', null]);
  const received = await cli(recipient, ['receive', n.id]);
  assert.deepEqual([received.code, received.json.entry.state], [0, 'received']);
  const status = await cli(sender, ['status', n.id]);
  assert.deepEqual([status.json.entry.state, status.json.entry.route.receivedAt], ['received', received.json.entry.route.receivedAt]);
  assert.equal((await cli(LOCAL, ['recover', 'status', n.id])).json.entry.state, 'received');
});

test('receipt and withdrawal race to one outcome, and the clock settles a notice before either', { timeout: 30000 }, async (t) => {
  const { state, recipient, sender, open, serve, client, notice } = await world(t);
  const inbox = await open();
  await serve(inbox);
  const [a, b] = [await client(), await client()];
  for (let round = 0; round < 4; round++) {
    const n = notice();
    assert.equal((await a.request('agent.submit', { actor: sender, recipient, message: n })).ok, true);
    const [got, gone] = await Promise.all([
      a.request('agent.receive', { actor: recipient, id: n.id, revision: null }),
      b.request('agent.withdraw', { actor: sender, id: n.id }),
    ]);
    // Exactly one write lands; the loser reports the winner's outcome and both parties read the same state.
    assert.equal([got, gone].filter((r) => r.ok).length, 1, JSON.stringify([got, gone]));
    const final = got.ok ? 'received' : 'withdrawn';
    assert.equal(detail(got.ok ? gone : got), final.toUpperCase());
    assert.equal((await a.request('agent.get', { actor: recipient, id: n.id })).entry.state, final);
    assert.equal((await b.request('agent.status', { actor: sender, id: n.id })).entry.state, final);
  }
  const late = notice();
  await a.request('agent.submit', { actor: sender, recipient, message: late });
  state.now = late.body.expiresAt;
  assert.equal(detail(await a.request('agent.receive', { actor: recipient, id: late.id, revision: null })), 'EXPIRED');
  assert.equal(detail(await b.request('agent.withdraw', { actor: sender, id: late.id })), 'EXPIRED');
  assert.equal((await b.request('agent.status', { actor: LOCAL, id: late.id })).entry.state, 'expired');
});

test('a reservation survives disconnect, service restart and process replacement; manual recovery still works', { timeout: 30000 }, async (t) => {
  const { state, sender, spare, live, open, serve, socketPath, client, attempt, notice, slots } = await world(t);
  const { member: worker, exit } = live('claude-code:worker');
  const to = { kind: 'agent', agentId: worker.agentId };
  let inbox = await open();
  let stop = await serve(inbox);
  const n = notice({ to });
  await inbox.addressed.submit(sender, worker, n);
  // The caller writes its attempt and hangs up before the reply: the push slot is still spent.
  await new Promise((resolve, reject) => {
    const raw = net.connect(socketPath, () => raw.end(`${JSON.stringify({ op: 'agent.attempt', reqId: 1, actor: worker, deadline: monotonicMs() + 5000, ...MID_TURN })}\n`));
    raw.on('close', resolve).on('error', reject);
  });
  const settle = await client();
  for (let i = 0; i < 50 && slots(inbox, n.id)[0] === null; i++) await settle.request('agent.status', { actor: LOCAL, id: n.id });
  assert.deepEqual(slots(inbox, n.id), ['claude-code:PreToolUse', null]);
  await settle.close();
  // Restart the service on the same state: the spent push slot stays spent and the fallback is owed exactly once.
  await stop();
  inbox = await open();
  stop = await serve(inbox);
  const c = await client();
  assert.deepEqual(ids((await attempt(c, MID_TURN, worker)).notices), []);
  assert.deepEqual(ids((await attempt(c, TURN_END, worker)).notices), [n.id]);
  assert.deepEqual(ids((await attempt(c, TURN_END, worker)).notices), []);
  const second = notice({ to });
  await inbox.addressed.submit(sender, worker, second);
  // The worker session's process exits and the session is replaced: the replacement is a different binding,
  // never offered either notice and unable to read them.
  await exit();
  const replacement = { ...worker, process: spare };
  state.registry = { ...state.registry, [worker.agentId]: { ...state.registry[worker.agentId], process: spare } };
  for (const fields of [MID_TURN, TURN_END]) assert.deepEqual(ids((await attempt(c, fields, replacement)).notices), []);
  assert.equal(detail(await c.request('agent.get', { actor: replacement, id: second.id })), 'NOT_FOUND');
  assert.deepEqual(slots(inbox, second.id), [null, null]);
  // The sender sees the replacement in status; the local user recovers both notices by hand.
  assert.equal((await c.request('agent.status', { actor: sender, id: second.id })).bindings.recipient, 'replaced');
  for (const id of [n.id, second.id]) {
    const withdrawn = await c.request('agent.withdraw', { actor: LOCAL, id });
    assert.deepEqual([withdrawn.ok, withdrawn.entry.withdrawal], [true, { reason: 'user' }], JSON.stringify(withdrawn));
  }
});

test('simultaneous mid-turn and Stop attempts spend each slot once and share the Stop batch with questions and broadcasts', { timeout: 30000 }, async (t) => {
  const { state, recipient, sender, open, serve, client, attempt, notice, question, slots } = await world(t);
  const inbox = await open();
  await serve(inbox);
  const q = question(), notices = [notice(), notice(), notice()];
  await inbox.addressed.submit(sender, recipient, q);
  for (const n of notices) await inbox.addressed.submit(sender, recipient, n);
  const opened = await inbox.broadcast?.open({ id: randomUUID(), actor: LOCAL, proposal: { purpose: 'information', deadline: state.now + 60_000, text: 'fixture' } });
  assert.equal(opened?.error ?? null, null);
  const [mid, stop] = [await client(), await client()];
  const STOP = { ...TURN_END, includeBroadcasts: true };
  const shown = { push: [], fallback: [] };
  let broadcasts = 0;
  for (let round = 0; round < 3; round++) {
    const [pushed, batch] = await Promise.all([attempt(mid, MID_TURN), attempt(stop, STOP)]);
    // Mid-turn replies carry notices only.
    assert.deepEqual(Object.keys(pushed), ['reqId', 'ok', 'notices']);
    shown.push.push(...ids(pushed.notices));
    // The concurrent reservations can leave the Stop's question binding probe stale twice; the existing question
    // path then refuses the whole Stop attempt, which the Stop presenter turns into an abstention.
    if (!batch.ok) { assert.equal(batch.error.code, 'BINDING_UNCONFIRMED'); continue; }
    // A Stop batch keeps its question first, then broadcasts, and fills at most four places.
    assert.deepEqual(ids(batch.requests), [q.id]);
    assert.ok(ids(batch.requests).length + batch.broadcasts.length + ids(batch.notices).length <= 4);
    broadcasts += batch.broadcasts.length;
    shown.fallback.push(...ids(batch.notices));
  }
  // Settled one at a time, the Stop owes each notice its fallback exactly once.
  for (let i = 0; i < 3; i++) {
    const batch = await attempt(stop, STOP);
    assert.deepEqual(ids(batch.requests), [q.id]);
    broadcasts += batch.broadcasts.length;
    shown.fallback.push(...ids(batch.notices));
  }
  assert.ok(broadcasts >= 1, 'the broadcast shares a Stop batch');
  assert.deepEqual([shown.push, shown.fallback.sort()], [ids(notices), ids(notices).sort()]);
  assert.deepEqual(notices.map((n) => slots(inbox, n.id)), notices.map(() => ['claude-code:PreToolUse', 'claude-code:Stop']));
  for (const n of notices) assert.equal(inbox.retained().find((e) => e.id === n.id).log.filter((row) => row.cause.startsWith('slot:')).length, 2);
});

test('on the real hook a slow service, a guard denial and a presented notice all leave the tool call unchanged', { timeout: 60000 }, async (t) => {
  const { p, recipient, sender, open, serve, socketPath, notice, configure, tool, slots } = await world(t);
  await configure();
  // A service that accepts and never answers: the presenter is skipped within the hook's budget.
  const accepted = new Set(), silent = net.createServer((socket) => { accepted.add(socket); });
  await new Promise((resolve) => silent.listen(socketPath, resolve));
  const started = Date.now();
  const slow = await tool();
  assert.deepEqual([slow.exitCode, slow.stdout], [0, '']);
  assert.match(slow.stderr, /ADDRESSED_DELIVERY_SKIPPED: PreToolUse deadline/);
  assert.ok(Date.now() - started < 5_000, `slow service held the tool call ${Date.now() - started} ms`);
  for (const socket of accepted) socket.destroy();
  await new Promise((resolve) => silent.close(resolve));
  const inbox = await open();
  await serve(inbox);
  const n = notice();
  await inbox.addressed.submit(sender, recipient, n);
  // A mandatory guard that denies wins outright: no presenter runs and the push slot stays unused.
  await writeFile(join(p.stateDir, 'deny-guard'), '#!/bin/sh\ncat >/dev/null\nprintf \'{"decision":"deny","reason":"fixture denial"}\'\n', { mode: 0o755 });
  await configure([{ name: 'deny', role: 'guard', kinds: ['before-tool'], harnesses: ['claude-code'], argv: ['deny-guard'], timeoutMs: 3000 }]);
  const denied = await tool();
  assert.equal(denied.exitCode, 2, denied.stderr);
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecisionReason, 'fixture denial');
  assert.ok(!denied.stdout.includes(n.id));
  assert.deepEqual(slots(inbox, n.id), [null, null]);
  // With only the presenter, the notice arrives as context and the tool input is passed through untouched.
  await configure();
  const shown = await tool(payload({ tool_input: { command: 'echo kept' } }));
  assert.equal(shown.exitCode, 0, shown.stderr);
  assert.ok(shown.stdout.includes(n.id) && !shown.stdout.includes('PRIVATE_NOTICE'), shown.stdout);
  assert.doesNotMatch(shown.stdout, /deny|block|updatedInput|permissionDecision|echo kept/);
  assert.deepEqual(slots(inbox, n.id), ['claude-code:PreToolUse', null]);
});
