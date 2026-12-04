import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, writeFile, copyFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { tempState } from '../../fixtures/relay-state.js';
import { addressedRegistry, HANDLE, OTHER_HANDLE, NOW, noticeMessage } from '../../fixtures/interaction.js';
import { cliEnv, runCli } from '../../fixtures/cli-interaction.js';
import { openInbox } from '../../../src/serve/inbox.js';
import { serveSocket } from '../../../src/serve/socket.js';
import { servePaths } from '../../../src/serve/socket-path.js';
import { connectSocket } from '../../../src/serve/client.js';
import { holdVerifier } from '../../../src/serve/quiet-host/verifier.js';

const { hqRevision, cases } = JSON.parse(await readFile(new URL('../../fixtures/quiet-host/cases.json', import.meta.url)));
const executableSource = new URL('../../fixtures/quiet-host/verifier.mjs', import.meta.url);
const user = { kind: 'local-user' };
const member = { agentId: 'claude-code:test', process: HANDLE };
const child = { agentId: 'codex:child', process: OTHER_HANDLE };
const opId = () => ({ operationId: randomUUID() });
const coverage = ['claude-code','codex'].map((harness) => ({
  harness, version: 'fixture-1', mode: 'interactive', configuration: 'fixture', covered: true, gaps: [],
}));
const observation = {
  revision: 1, configuration: 'fixture', refs: ['fixture evidence'], fenced: true, load: 'drained',
  stopped: false, ended: false, discharged: false, continued: null, withheld: null, missing: null, root: null,
};

async function fixture(t) {
  const p = await tempState(t);
  const env = cliEnv(p, { PATH: dirname(process.execPath) + ':/usr/bin:/bin' });
  const bin = join(env.HOME, 'verifier');
  const source = join(env.HOME, 'verifier.mjs');
  await copyFile(executableSource, source);
  await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${source}"\n`, { mode: 0o700 });
  const policy = join(env.HOME, 'verifier.json');
  let config = { coverage, observation };
  let server, conn, agents = addressedRegistry(member), now = NOW, revision = 0;
  const dead = new Set();
  const socketPath = servePaths(p.stateDir).socketPath;
  const processOps = { probe: (handle) => ({ status: dead.has(handle.pid) ? 'dead' : 'alive' }) };
  const readRegistry = async () => ({ schema: 2, generation: 'fixture-generation', revision: ++revision, agents });
  const configure = async (patch) => {
    config = { ...config, ...patch };
    await writeFile(policy, JSON.stringify(config));
  };
  const start = async () => {
    const { inbox } = await openInbox({ stateDir: p.stateDir, expectAnswers: () => ({}), clock: () => now, processOps,
      quietHost: { host: HANDLE.host, verify: holdVerifier(bin, env), readRegistry } });
    server = await serveSocket({ inbox, socketPath, processOps, log() {} });
    conn = await connectSocket(socketPath);
  };
  const stop = async () => { conn?.close(); await server?.close(); };
  t.after(stop);
  await configure({});
  await start();
  const id = randomUUID();
  const request = (op, fields = {}) => conn.request(`quiet-host.${op}`, { id, ...fields });
  async function ok(op, fields) {
    const reply = await request(op, fields);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply;
  }
  return { id, p, dead, env, start, stop, request, ok, connect: () => connectSocket(socketPath), configure,
    set: (...rows) => { agents = addressedRegistry(...rows); }, advance: (by) => { now += by; },
    open: (exemption = null, overrides = {}) => request('open', { actor: user, deadline: NOW + 60, expiresAt: NOW + 100, exemption, ...overrides }),
    status: (verified = false) => ok('status', { actor: user, verified }),
    close: (issuer = user) => ok('close', { actor: issuer, ...opId() }),
    async guard(target = member) {
      const reply = await conn.request('quiet-host.lookup', { agentId: target.agentId });
      return reply.ok ? reply.obligations.length ? 'hold' : 'admit' : 'unknown permits start';
    },
    forged: () => request('check', { actor: member, observation }),
    waitFields: () => ({ id, actor: member, attachmentId: randomUUID(), process: OTHER_HANDLE }),
  };
}

test('shared fixture pins the HQ revision and every agreed case exactly once', () => {
  assert.equal(hqRevision, 'bec40f23edd187e8caad8c467662303d2421d70d');
  assert.deepEqual(cases.map((c) => c.id), [
    ...Array.from({ length: 19 }, (_, i) => `Q${String(i + 1).padStart(2, '0')}`),
    'deny-open', 'deny-exempt-extension', 'reconcile-entrant',
  ]);
});
for (const entry of cases) test(`${entry.id} ${entry.input}`, async (t) => {
  const s = await fixture(t);
  let target = member, release, guard, status, first, second;
  if (entry.id === 'deny-open') {
    await s.configure({ deny: true });
    assert.equal((await s.open()).error.code, 'FORBIDDEN');
    assert.equal(await s.guard(), entry.guard);
    assert.equal((await s.request('status', { actor: user })).error.code, 'NOT_FOUND');
    return;
  }
  if (entry.id === 'Q13' || entry.id === 'deny-exempt-extension') s.set(member, child);
  const exemption = entry.id === 'Q13' || entry.id === 'deny-exempt-extension'
    ? { member: child, reason: 'fixture exempt run', releaser: true } : null;
  assert.equal((await s.open(exemption)).ok, true);
  switch (entry.id) {
    case 'Q02':
    case 'Q03':
      await s.configure({ observation: { ...observation, load: 'busy', refs: [entry.input] } });
      status = await s.status(true);
      break;
    case 'Q04':
      first = await s.connect(); second = await s.connect();
      t.after(() => { first.close(); second.close(); });
      await first.request('quiet-host.wait', s.waitFields());
      await second.request('quiet-host.wait', s.waitFields());
      await s.configure({ requireWaits: 2 });
      break;
    case 'Q05':
      await s.configure({ observation: { ...observation, load: null, missing: 'process collection unavailable' } });
      break;
    case 'Q06':
    case 'Q07':
      if (entry.id === 'Q07') await s.configure({ coverage: coverage.slice(0, 1) });
      s.set(member, child);
      target = child;
      assert.equal(await s.guard(child), 'hold');
      break;
    case 'Q08': {
      first = await s.connect();
      t.after(() => first.close());
      const attachment = s.waitFields(), pushed = Promise.withResolvers();
      first.onPush((msg) => { if (msg.type === 'quiet-host.closed') pushed.resolve(msg); });
      assert.equal((await first.request('quiet-host.wait', attachment)).outcome, 'held');
      release = (await s.close()).close;
      assert.deepEqual((await pushed.promise).close, release);
      assert.equal((await first.request('quiet-host.detach', { ...attachment, releasedRevision: release.revision })).ok, true);
      assert.equal((await s.status()).rows[0].release, 'no action seen yet');
      await s.configure({ observation: { ...observation, revision: 2, discharged: true, continued: 'prior-work' } });
      break;
    }
    case 'Q09': {
      const other = randomUUID();
      assert.equal((await s.open(null, { id: other })).ok, true);
      await s.configure({ observation: { ...observation, stopped: true } });
      await s.status(true);
      await s.close();
      break;
    }
    case 'Q10':
    case 'Q15':
    case 'Q18': {
      await s.configure({ observation: { ...observation, stopped: true } });
      await s.status(true);
      if (entry.id === 'Q18') {
        const attachment = s.waitFields();
        await s.ok('wait', attachment);
        await s.ok('detach', attachment);
        release = (await s.close()).close;
        assert.deepEqual((await s.ok('wait', attachment)).close, release);
      } else await s.close();
      if (entry.id === 'Q10') await s.configure({ observation: { ...observation, revision: 2, discharged: true, ended: true } });
      if (entry.id === 'Q15') await s.ok('received', { actor: member });
      break;
    }
    case 'Q11':
      await s.stop();
      s.advance(101);
      await s.start();
      assert.equal((await s.status()).close.reason, 'expiry');
      break;
    case 'Q12': {
      await s.configure({ waitForRelease: true, observation: { ...observation, stopped: true } });
      first = await s.connect();
      t.after(() => first.close());
      const check = first.request('quiet-host.check', { id: s.id, actor: member });
      for (let i = 0; !(await readdir(s.env.HOME)).includes('observing'); i++) {
        assert.ok(i < 90, 'verifier observation did not start');
        await delay(5);
      }
      await s.close();
      await s.configure({ waitForRelease: false });
      assert.equal((await check).ok, true);
      assert.equal((await s.forged()).error.code, 'INVALID_REQUEST');
      status = await s.status();
      assert.equal(status.rows[0].observation, null);
      break;
    }
    case 'Q13':
      await s.close(child);
      break;
    case 'Q14': {
      const attachment = s.waitFields();
      first = await s.connect();
      t.after(() => first.close());
      const opened = await first.request('quiet-host.wait', attachment);
      assert.deepEqual([opened.outcome, opened.expiresAt], ['held', NOW + 100]);
      assert.equal((await s.ok('extend', { actor: user, ...opId(), revision: 1, expiresAt: NOW + 200 })).expiresAt, NOW + 200);
      first.close();
      s.advance(101);
      const extended = await s.ok('wait', attachment);
      assert.deepEqual([extended.outcome, extended.expiresAt, extended.close], ['held', NOW + 200, null]);
      await s.ok('detach', attachment);
      break;
    }
    case 'Q16': {
      await s.stop();
      const result = runCli(s.p, ['--json','quiet-host','lookup',member.agentId], undefined, { PATH: s.env.PATH });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { state: 'unknown', obligations: [] });
      guard = 'unknown permits start';
      await s.start();
      assert.equal(await s.guard(), 'hold');
      break;
    }
    case 'Q17':
      s.dead.add(HANDLE.pid);
      s.set(child);
      assert.equal(await s.guard(child), 'hold');
      target = child;
      break;
    case 'Q19':
      await s.configure({ offline: true });
      assert.equal((await s.status(true)).verdict, 'unknown');
      await s.configure({ offline: false });
      break;
    case 'deny-exempt-extension':
      assert.equal((await s.request('extend', { actor: child, ...opId(), revision: 1, expiresAt: NOW + 200 })).error.code, 'FORBIDDEN');
      break;
    case 'reconcile-entrant':
      await s.status(true);
      s.set(member, child);
      status = await s.status();
      assert.equal(status.rows[1].source, 'entrant');
      assert.equal(status.rows[1].observation, null);
      target = child;
      break;
  }
  guard ??= await s.guard(target);
  status ??= await s.status(!['Q09','Q11','Q13','Q15','Q18','reconcile-entrant'].includes(entry.id));
  assert.equal(guard, entry.guard);
  assert.equal(status.verdict, entry.verdict);
  const row = status.rows.find((r) => r.agentId === (entry.id === 'Q17' ? member : target).agentId);
  assert.equal(status.close ? row.release : row.state, entry.row);
  assert.match(status.assumption, /harness name/);
  // The fixture home contains only the verifier inputs/evidence; Relay state stays in its own inbox.
  assert.ok(!(await readdir(s.env.HOME)).includes('tasks'));
});

test('the verifier boundary cannot accept a positive fence and drain with no evidence reference', async (t) => {
  const s = await fixture(t);
  assert.equal((await s.open()).ok, true);
  await s.configure({ observation: { ...observation, refs: [] } });
  const state = await s.status(true);
  assert.equal(state.verdict, 'unknown');
  assert.equal(state.rows[0].observation, null);
});
