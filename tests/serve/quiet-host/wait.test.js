import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tempState } from '../../fixtures/relay-state.js';
import { addressedRegistry, HANDLE, OTHER_HANDLE, NOW } from '../../fixtures/interaction.js';
import { openInbox } from '../../../src/serve/inbox.js';
import { serveSocket } from '../../../src/serve/socket.js';
import { connectSocket } from '../../../src/serve/client.js';

const actor = { agentId: 'claude-code:s1', process: HANDLE };
const user = { kind: 'local-user' };
const socketWait = (id, process = OTHER_HANDLE) => ({ actor, id, process, attachmentId: randomUUID() });

async function fixture(t) {
  const { stateDir } = await tempState(t);
  const path = join(stateDir, 'relay.sock');
  const processOps = { probe: () => ({ status: 'alive' }) };
  let now = NOW, server = null;
  const restart = async () => {
    await server?.close();
    const { inbox } = await openInbox({ stateDir, clock: () => now, processOps, expectAnswers: () => ({}),
      quietHost: { host: HANDLE.host, readRegistry: async () => ({ schema: 2, generation: 'fixture', revision: 1, agents: addressedRegistry(actor) }),
        verify: async ({ call }) => call === 'authorize' ? { authorized: true } : null } });
    server = await serveSocket({ inbox, socketPath: path, processOps, log() {} });
  };
  t.after(async () => { await server?.close(); });
  await restart();
  const connect = () => connectSocket(path);
  const open = async (conn) => {
    const id = randomUUID();
    assert.equal((await conn.request('quiet-host.open', { id, actor: user, deadline: NOW + 20, expiresAt: NOW + 100, exemption: null })).ok, true);
    return id;
  };
  return { connect, open, restart, advance: (by) => { now += by; } };
}

test('two waits attach, one detaches, and the other reattaches after restart to the saved close', async (t) => {
  const { connect, open, restart } = await fixture(t);
  let a = await connect(), b = await connect();
  const id = await open(a), one = socketWait(id), two = socketWait(id, { ...OTHER_HANDLE, pid: OTHER_HANDLE.pid + 1 });
  assert.equal((await a.request('quiet-host.wait', one)).outcome, 'held');
  assert.equal((await b.request('quiet-host.wait', two)).expiresAt, NOW + 100);
  assert.equal((await a.request('quiet-host.detach', one)).ok, true);
  await restart();
  a = await connect(); b = await connect();
  const status = await a.request('quiet-host.status', { id, actor: user });
  assert.deepEqual(status.rows[0].waits.map((r) => r.id), [two.attachmentId]);
  const { close } = await a.request('quiet-host.close', { id, actor: user, operationId: randomUUID() });
  const late = await b.request('quiet-host.wait', two);
  assert.deepEqual([late.outcome, late.close], ['released', close]);
  assert.equal((await b.request('quiet-host.detach', { ...two, releasedRevision: close.revision })).ok, true);
  assert.equal((await a.request('quiet-host.status', { id, actor: user })).rows[0].woke, true);
});

test('an attached waiter gets expiry only from the recovered durable request', async (t) => {
  const { connect, open, restart, advance } = await fixture(t);
  let conn = await connect();
  const id = await open(conn), wait = socketWait(id);
  assert.equal((await conn.request('quiet-host.wait', wait)).outcome, 'held');
  advance(101);
  await restart();
  conn = await connect();
  const reply = await conn.request('quiet-host.wait', wait);
  assert.equal(reply.outcome, 'released');
  assert.equal(reply.close.reason, 'expiry');
  await conn.request('quiet-host.detach', { ...wait, releasedRevision: reply.close.revision });
});

test('a live waiter learns an extension after reconnect and returns only the later close', async (t) => {
  const { waitQuietHost } = await import('../../../src/cli/quiet-host.js');
  const { servePaths } = await import('../../../src/serve/socket-path.js');
  const p = await tempState(t);
  const path = servePaths(p.stateDir).socketPath;
  const processOps = { probe: () => ({ status: 'alive' }) };
  const notices = [];
  let inbox, server;
  async function start() {
    ({ inbox } = await openInbox({ stateDir: p.stateDir, expectAnswers: () => ({}), processOps,
      onCommit: (entry) => notices.push(entry),
      quietHost: { host: HANDLE.host, readRegistry: async () => ({ schema: 2, generation: 'fixture', revision: 1, agents: addressedRegistry(actor) }),
        verify: async ({ call }) => call === 'authorize' ? { authorized: true } : null } }));
    server = await serveSocket({ inbox, socketPath: path, processOps, log() {} });
  }
  await start();
  t.after(async () => { await server?.close(); });
  const id = randomUUID(), now = Date.now(), input = socketWait(id);
  await inbox.quietHost.open({ actor: user, id, deadline: now + 100, expiresAt: now + 1000, exemption: null });
  const controller = new AbortController();
  t.after(() => controller.abort());
  const waiting = waitQuietHost(path, input, 2500, controller.signal);
  // Observe durable attachment before cutting the transport.
  for (let i = 0; !notices.some((entry) => entry.rows?.[0].waits.length); i++) {
    assert.ok(i < 50, 'wait never attached');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await server.close();
  await start();
  await inbox.quietHost.extend({ actor: user, id, operationId: randomUUID(), revision: 1, expiresAt: now + 3000 });
  const client = await connectSocket(path);
  try {
    let withheld = false;
    const watch = await client.request('quiet-host.status', { actor: user, id });
    assert.equal(watch.rows[0].waits[0].id, input.attachmentId);
    await Promise.race([waiting.then(() => { withheld = true; }), new Promise((resolve) => setTimeout(resolve, 1050))]);
    assert.equal(withheld, false);
    const close = await client.request('quiet-host.close', { actor: user, id, operationId: randomUUID() });
    assert.deepEqual(await waiting, { id, outcome: 'released', close: close.close, expiresAt: now + 3000 });
  } finally { client.close(); controller.abort(); await waiting.catch(() => {}); }
});

test('the CLI reports unknown for an unavailable guard lookup and rejects native hints on open', async (t) => {
  const { runCli } = await import('../../fixtures/cli-interaction.js');
  const p = await tempState(t);
  const r = runCli(p, ['--json', 'quiet-host', 'lookup', actor.agentId]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { state: 'unknown', obligations: [] });
  const now = Date.now();
  const foreign = runCli(p, ['quiet-host', 'open', randomUUID(), '--deadline', String(now + 10000), '--expires-at', String(now + 20000)],
    undefined, { CODEX_THREAD_ID: randomUUID() });
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /NO_SESSION|UNRESOLVED|FORBIDDEN|NOT_REGISTERED|MISSING_HINT/);
});

test('a disconnected CLI wait reports the last known expiry without claiming release', async (t) => {
  const { writeFile } = await import('node:fs/promises');
  const { spawnLines } = await import('../../fixtures/spawn-lines.js');
  const { cliEnv } = await import('../../fixtures/cli-interaction.js');
  const { servePaths } = await import('../../../src/serve/socket-path.js');
  const p = await tempState(t);
  const env = cliEnv(p);
  const processOps = { probe: () => ({ status: 'alive' }) };
  const { inbox } = await openInbox({ stateDir: p.stateDir, processOps, expectAnswers: () => ({}),
    quietHost: { host: HANDLE.host, readRegistry: async () => ({ schema: 2, generation: 'fixture', revision: 1, agents: addressedRegistry(actor) }),
      verify: async ({ call }) => call === 'authorize' ? { authorized: true } : null } });
  const server = await serveSocket({ inbox, socketPath: servePaths(p.stateDir).socketPath, processOps, log() {} });
  t.after(() => server.close());
  const script = join(env.HOME, 'wait.mjs');
  const main = new URL('../../../bin/relay.js', import.meta.url);
  await writeFile(script, `import {Socket} from 'node:net';
    import {main} from ${JSON.stringify(main.href)};
    // A fixture-only marker proves the CLI consumed the attached reply before the outage.
    const emit = Socket.prototype.emit;
    let attachReply = '';
    Socket.prototype.emit = function(event, ...args) {
      const result = emit.call(this, event, ...args);
      if (event === 'data' && typeof args[0] === 'string') {
        attachReply = (attachReply + args[0]).slice(-2048);
        if (attachReply.includes('"outcome":"held"')) {
          Socket.prototype.emit = emit;
          console.log(JSON.stringify({attached:true}));
        }
      }
      return result;
    };
    const binding = ${JSON.stringify(actor)};
    process.exit(await main(process.argv.slice(2), {whoami: async () => ({
      status: 'resolved', harness: 'claude-code', agent: {id: binding.agentId, process: binding.process, scope: 'session'},
    })}));\n`);
  const id = randomUUID(), now = Date.now(), expiresAt = now + 2000;
  await inbox.quietHost.open({ actor: user, id, deadline: now + 100, expiresAt, exemption: null });
  const proc = spawnLines(t, script, ['--json', 'quiet-host', 'wait', id, '--slice-ms', '4000'], { env });
  await proc.next((msg) => msg.attached === true, 3000);
  await server.close();
  const outcome = await proc.next((msg) => msg.id === id, 4500);
  assert.deepEqual(outcome, { id, expiresAt, outcome: 'service unavailable at last known expiry' });
  assert.equal((await proc.exited).code, 1);
});
