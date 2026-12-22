import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOOKUP_MS, presentMidTurn } from '../../src/delivery/mid-turn.js';
import { connectSocket } from '../../src/serve/client.js';
import { monotonicMs } from '../../src/identity/addressed.js';
import { HANDLE } from '../fixtures/interaction.js';

const actor = { agentId: 'claude-code:sess', process: HANDLE };
const pending = { ok: true, pending: true };
const row = (sender = 'codex:other') => ({ id: randomUUID(), sender });

/** A fixture service answering each operation from `replies`; an operation without one is never answered. It never
 * closes its side, so a presentation that waits for the service to hang up never returns. */
async function fixture(t, replies) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-mid-turn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = join(dir, 'serve.sock'), requests = [];
  let connections = 0;
  if (replies !== null) {
    const sockets = new Set();
    const server = net.createServer({ allowHalfOpen: true }, (conn) => {
      connections++; sockets.add(conn);
      conn.on('error', () => {});
      conn.on('data', (data) => {
        const request = JSON.parse(data.toString());
        requests.push(request);
        const reply = replies[request.op];
        if (reply !== undefined) conn.write(`${JSON.stringify({ reqId: request.reqId, ...reply })}\n`);
      });
    });
    await new Promise((resolve) => server.listen(socketPath, resolve));
    t.after(() => { for (const s of sockets) s.destroy(); return new Promise((resolve) => server.close(resolve)); });
  }
  const present = (budget = 2000) => presentMidTurn({ connect: connectSocket, socketPath, actor, deadline: monotonicMs() + budget });
  return { requests, present, connections: () => connections };
}

test('a pending notice is looked up and reserved on one connection, and comes back as one pointer', { timeout: 5000 }, async (t) => {
  const notice = row();
  const { requests, present, connections } = await fixture(t, { 'agent.pending': pending, 'agent.attempt': { ok: true, notices: [notice] } });
  const { context, ...rest } = await present();
  assert.deepEqual(rest, {});
  assert.ok(context.includes(`${notice.id} from ${notice.sender}`) && context.includes('relay addressed receive ID'), context);
  assert.deepEqual(requests.map(({ op, actor: a, boundary, notices }) => ({ op, a, boundary, notices })), [
    { op: 'agent.pending', a: actor, boundary: 'mid-turn', notices: undefined },
    { op: 'agent.attempt', a: actor, boundary: undefined, notices: { boundary: 'mid-turn' } },
  ]);
  assert.equal(connections(), 1);
});

test('a lookup that is not positive reserves nothing and names why', { timeout: 5000 }, async (t) => {
  for (const [reply, skipped] of [[{ ok: true, pending: false }, 'empty'], [{ ok: false, error: { code: 'INVALID_INPUT', message: 'x' } }, 'unavailable'],
    [{ ok: true }, 'unavailable']]) {
    const { requests, present } = await fixture(t, { 'agent.pending': reply });
    assert.deepEqual(await present(), { skipped });
    assert.deepEqual(requests.map((r) => r.op), ['agent.pending']);
  }
  const { present } = await fixture(t, null);
  assert.deepEqual(await present(), { skipped: 'unavailable' });
  assert.deepEqual(await present(-1), { skipped: 'deadline' });
});

test('a silent service costs the lookup bound; a slow reservation has the whole budget, and no more', { timeout: 5000 }, async (t) => {
  const silent = await fixture(t, {});
  let started = monotonicMs();
  assert.deepEqual(await silent.present(), { skipped: 'deadline' });
  assert.ok(monotonicMs() - started < LOOKUP_MS + 400, `${monotonicMs() - started}`);
  const slow = await fixture(t, { 'agent.pending': pending });
  started = monotonicMs();
  assert.deepEqual(await slow.present(400), { failed: 'DEADLINE' });
  const spent = monotonicMs() - started;
  assert.ok(spent >= 390 && spent < 1000, `${spent}`);
});

test('a reply ends the presentation at once, even when the service never closes its side', { timeout: 5000 }, async (t) => {
  for (const [replies, key] of [[{ 'agent.pending': { ok: true, pending: false } }, 'skipped'],
    [{ 'agent.pending': pending, 'agent.attempt': { ok: true, notices: [row()] } }, 'context'],
    [{ 'agent.pending': pending, 'agent.attempt': { ok: false, error: { code: 'BINDING_UNCONFIRMED', message: 'x' } } }, 'failed']]) {
    const { present } = await fixture(t, replies);
    const started = monotonicMs();
    assert.deepEqual(Object.keys(await present(3000)), [key]);
    assert.ok(monotonicMs() - started < 1000, `${key} ${monotonicMs() - started}`);
  }
});

test('a reservation the service refuses or garbles presents nothing', { timeout: 5000 }, async (t) => {
  const same = row();
  for (const [reply, expected] of [
    [{ ok: false, error: { code: 'BINDING_UNCONFIRMED', message: 'x' } }, { failed: 'UNCONFIRMED' }],
    [{ ok: true }, { failed: 'INVALID_REPLY' }],
    [{ ok: true, notices: [{ ...row(), text: 'PRIVATE' }] }, { failed: 'INVALID_REPLY' }],
    [{ ok: true, notices: [same, same] }, { failed: 'INVALID_REPLY' }],
    [{ ok: true, notices: Array.from({ length: 5 }, () => row()) }, { failed: 'INVALID_REPLY' }],
    // The service could not confirm a binding, or another boundary or a receipt took the slot after the lookup.
    [{ ok: true, notices: [] }, { failed: 'NOT_RESERVED' }],
  ]) {
    const { present } = await fixture(t, { 'agent.pending': pending, 'agent.attempt': reply });
    assert.deepEqual(await present(), expected, JSON.stringify(reply));
  }
});
