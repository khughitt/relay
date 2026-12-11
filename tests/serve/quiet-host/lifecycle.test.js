import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tempState } from '../../fixtures/relay-state.js';
import { HANDLE, NOW, noticeMessage } from '../../fixtures/interaction.js';
import { openInbox } from '../../../src/serve/inbox.js';
import { serveConfig } from '../../../src/serve/config.js';

const actor = { kind: 'local-user' };
async function setup(t, verify = async ({ call }) => call === 'authorize' ? { authorized: true } : null) {
  const { stateDir } = await tempState(t);
  let now = NOW;
  const open = async () => (await openInbox({ stateDir, clock: () => now, expectAnswers: () => ({}),
    quietHost: { host: HANDLE.host, readRegistry: async () => null, verify } })).inbox;
  return { inbox: await open(), open, advance: (ms) => { now += ms; } };
}
const proposal = () => ({ id: randomUUID(), actor, deadline: NOW + 25, expiresAt: NOW + 100, exemption: null });

test('authorizes only the local user and refuses denial or unavailable policy', async (t) => {
  const { inbox } = await setup(t, async () => null);
  await assert.rejects(async () => inbox.quietHost.open(proposal()), { code: 'VERIFIER_UNAVAILABLE' });
  await assert.rejects(async () => inbox.quietHost.open({ ...proposal(), actor: { agentId: 'codex:test', process: HANDLE } }), { code: 'FORBIDDEN' });
  assert.equal(inbox.seq(), 0);
  const denied = await setup(t, async () => ({ authorized: false }));
  await assert.rejects(denied.inbox.quietHost.open(proposal()), { code: 'FORBIDDEN' });
});

test('late verifier reply cannot revive a closed hold, and replay returns its recorded close', async (t) => {
  const entered = Promise.withResolvers(), policy = Promise.withResolvers();
  const { inbox } = await setup(t, async (req) => {
    if (req.call !== 'authorize') return null;
    if (req.revision === 0) return { authorized: true };
    entered.resolve();
    return policy.promise;
  });
  const p = proposal();
  const first = await inbox.quietHost.open(p);
  assert.deepEqual(await inbox.quietHost.open(p), first);
  await assert.rejects(inbox.quietHost.open({ ...p, deadline: p.deadline + 1 }), { code: 'ID_CONFLICT' });
  const extension = inbox.quietHost.extend({ actor, id: p.id, operationId: randomUUID(), revision: 1, expiresAt: NOW + 200 });
  const rejected = assert.rejects(extension, { code: 'STALE_HOLD' });
  await entered.promise;
  assert.equal((await inbox.notify(noticeMessage())).error, null);
  const close = { actor, id: p.id, operationId: randomUUID() };
  const closed = await inbox.quietHost.close(close);
  policy.resolve({ authorized: true });
  await rejected;
  assert.deepEqual(await inbox.quietHost.close(close), closed);
  assert.equal(closed.close.revision, 2);
});

test('a recovered hold closes at its authoritative expiry before accepting a late close', async (t) => {
  const { inbox, open, advance } = await setup(t);
  const p = proposal();
  await inbox.quietHost.open(p);
  advance(101);
  const reloaded = await open();
  const { close } = await reloaded.quietHost.close({ actor, id: p.id, operationId: randomUUID() });
  assert.deepEqual(close, { at: p.expiresAt, reason: 'expiry', revision: 2, actor: 'service', operationId: null });
});

test('the verifier path is a service-only absolute executable setting', () => {
  assert.throws(() => serveConfig({ RELAY_HOLD_VERIFIER: 'relative' }), { code: 'INVALID_CONFIG' });
  assert.equal(serveConfig({}).holdVerifier, null);
});

test('a real hung verifier times out while another socket can still write', async (t) => {
  const fs = await import('node:fs/promises');
  const { dirname, join } = await import('node:path');
  const { serveSocket } = await import('../../../src/serve/socket.js');
  const { connectSocket } = await import('../../../src/serve/client.js');
  const { holdVerifier } = await import('../../../src/serve/quiet-host/verifier.js');
  const { createProcessOps } = await import('../../../src/bus/proc.js');
  const { stateDir } = await tempState(t);
  const executable = join(stateDir, 'verifier');
  await fs.writeFile(executable, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
  const env = { HOME: stateDir, PATH: dirname(process.execPath) };
  const processOps = createProcessOps();
  const { inbox } = await openInbox({ stateDir, clock: () => NOW, expectAnswers: () => ({}),
    quietHost: { host: HANDLE.host, readRegistry: async () => null, verify: holdVerifier(executable, env) } });
  const socketPath = join(stateDir, 'relay.sock');
  const server = await serveSocket({ inbox, socketPath, processOps, log() {} });
  const a = await connectSocket(socketPath), b = await connectSocket(socketPath);
  try {
    const pending = a.request('quiet-host.open', proposal());
    const notice = await b.request('notify', { message: noticeMessage() });
    assert.equal(notice.ok, true);
    assert.equal((await pending).error.code, 'VERIFIER_UNAVAILABLE');
  } finally { a.close(); b.close(); await server.close(); }
});

test('broadcast admission is independent of the quiet-host verifier and defaults off', () => {
  const env = { RELAY_HOLD_VERIFIER: '/fixture/hq' };
  assert.equal(serveConfig(env).broadcastAdmission, false);
  assert.equal(serveConfig({ ...env, RELAY_BROADCAST_ADMISSION: '0' }).broadcastAdmission, false);
  assert.equal(serveConfig({ RELAY_BROADCAST_ADMISSION: '1' }).broadcastAdmission, true);
  assert.throws(() => serveConfig({ ...env, RELAY_BROADCAST_ADMISSION: 'true' }), { code: 'INVALID_CONFIG' });
});
