import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { admitPresenter, lookupPending as lookup, presenterRoute } from '../../src/delivery/index.js';
import { connectSocket } from '../../src/serve/client.js';
import { monotonicMs } from '../../src/identity/addressed.js';
import { HANDLE } from '../fixtures/interaction.js';

const lookupPending = (request) => lookup({ connect: connectSocket, ...request });

const actor = { agentId: 'claude-code:sess', process: HANDLE };
const valid = (value) => ({ status: 'valid', value });
const event = (patch = {}) => ({ harness: 'claude-code', nativeEvent: 'PreToolUse', kind: 'before-tool',
  identity: valid({ agentId: actor.agentId, sessionId: 'sess' }), facts: {}, ...patch });

async function socketDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'relay-presenter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'serve.sock');
}
/** A fixture service that answers agent.pending with the given reply, or never answers. */
async function fixture(t, socketPath, reply) {
  const requests = [];
  const server = net.createServer((conn) => conn.once('data', (data) => {
    const request = JSON.parse(data.toString());
    requests.push(request);
    if (reply !== null) conn.end(`${JSON.stringify({ reqId: request.reqId, ...reply })}\n`);
  }));
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); for (const c of server.connections ?? []) c.destroy(); }));
  return requests;
}

test('a presenter route matches the event and its eligibility, never a retry', () => {
  assert.equal(presenterRoute(event())?.boundary, 'mid-turn');
  assert.equal(presenterRoute(event({ harness: 'codex' }))?.boundary, 'mid-turn');
  assert.equal(presenterRoute(event({ nativeEvent: 'Stop', kind: 'turn-end', facts: { stopHookActive: valid(false) } }))?.boundary, 'turn-end');
  for (const patch of [
    { nativeEvent: 'Stop', kind: 'turn-end', facts: { stopHookActive: valid(true) } },
    { nativeEvent: 'Stop', kind: 'turn-end', facts: {} },
    { identity: { status: 'invalid' } },
    { harness: 'agy' }, { nativeEvent: 'PostToolUse', kind: 'after-tool' }, { harness: 'codex', nativeEvent: 'Stop', kind: 'turn-end', facts: { stopHookActive: valid(false) } },
  ]) assert.equal(presenterRoute(event(patch)), null, JSON.stringify(patch));
});

test('the pending lookup reports pending, empty, unavailable or deadline within its bound', async (t) => {
  const socketPath = await socketDir(t);
  const ask = (deadline = monotonicMs() + 2000) => lookupPending({ socketPath, actor, boundary: 'mid-turn', deadline });
  assert.equal(await ask(), 'unavailable');
  assert.equal(await ask(monotonicMs() - 1), 'deadline');
});

for (const [label, reply, expected] of [
  ['positive', { ok: true, pending: true }, 'pending'], ['negative', { ok: true, pending: false }, 'empty'],
  ['refused', { ok: false, error: { code: 'INVALID_INPUT', message: 'x' } }, 'unavailable'], ['malformed', { ok: true }, 'unavailable'],
]) {
  test(`the pending lookup maps a ${label} reply`, async (t) => {
    const socketPath = await socketDir(t);
    const requests = await fixture(t, socketPath, reply);
    assert.equal(await lookupPending({ socketPath, actor, boundary: 'mid-turn', deadline: monotonicMs() + 2000 }), expected);
    assert.deepEqual(requests.map(({ op, actor: a, boundary }) => ({ op, actor: a, boundary })), [{ op: 'agent.pending', actor, boundary: 'mid-turn' }]);
  });
}

test('a slow service is a deadline, bounded by the lookup deadline', async (t) => {
  const socketPath = await socketDir(t);
  await fixture(t, socketPath, null);
  const started = monotonicMs();
  assert.equal(await lookupPending({ socketPath, actor, boundary: 'mid-turn', deadline: started + 150 }), 'deadline');
  assert.ok(monotonicMs() - started < 1000);
});

test('a mid-turn presenter launches only on a positive lookup; the Stop presenter is never gated', async () => {
  for (const [outcome, launches] of [['pending', 1], ['empty', 0], ['unavailable', 0], ['deadline', 0]]) {
    const diagnostics = [];
    let launched = 0, looked = 0;
    if (await admitPresenter({ route: { boundary: 'mid-turn' }, nativeEvent: 'PreToolUse', diagnostics,
      lookup: async () => { looked++; return outcome; } })) launched++;
    assert.deepEqual([looked, launched], [1, launches], outcome);
    assert.deepEqual(diagnostics, launches ? [] : [`ADDRESSED_DELIVERY_SKIPPED: PreToolUse ${outcome}`]);
  }
  const diagnostics = [];
  assert.equal(await admitPresenter({ route: { boundary: 'turn-end' }, nativeEvent: 'Stop', diagnostics,
    lookup: async () => { throw new Error('the Stop presenter must not look up'); } }), true);
  assert.deepEqual(diagnostics, []);
});

test('a fractional lookup deadline is bounded, not refused', async (t) => {
  const socketPath = await socketDir(t);
  await fixture(t, socketPath, { ok: true, pending: true });
  assert.equal(await lookupPending({ socketPath, actor, boundary: 'mid-turn', deadline: monotonicMs() + 1500.75 }), 'pending');
});
