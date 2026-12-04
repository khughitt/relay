import test from 'node:test';
import assert from 'node:assert/strict';
import net from "node:net";
import { openInbox } from "../src/serve/inbox.js";
import { serveSocket } from "../src/serve/socket.js";
import { addressedQuestion, addressedRegistry, HANDLE } from "./fixtures/interaction.js";
import { mkdir, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createProcessOps } from '../src/bus/proc.js';
import { relayError } from '../src/protocol.js';
import { TEST_SEARCH_PATH, tempPaths, writeSubscribers } from './fixtures/relay-state.js';
import { CWD, guard, observer, strip, hook, published } from './fixtures/dispatch.js';

const addressedStop = { name: 'addressed', purpose: 'addressed-delivery', role: 'guard', kinds: ['turn-end'],
  harnesses: ['claude-code'], nativeEvents: ['Stop'], argv: ['relay', 'addressed', 'stop'], timeoutMs: 750 };
const normalStop = (stop_hook_active = false) => JSON.stringify({ session_id: 'sess', cwd: CWD, stop_hook_active });
const guardExit = (reply, patch = {}) => ({
  status: 'exited', exitCode: 0, signal: null, stdout: JSON.stringify(reply), stderr: '', cleanup: 'complete', ...patch,
});

test('addressed Stop projects the supervisor handle only to its guard and skips retries', async (t) => {
  const p = await tempPaths(t);
  await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const mandatory = guard('required', 'allow', { kinds: ['turn-end'], harnesses: ['claude-code'] });
  await writeSubscribers(p, [strip(mandatory), addressedStop], { searchPath: [p.stateDir, ...TEST_SEARCH_PATH] });
  const inputs = [];
  let supervisorHandle;
  const supervise = async ({ sessionHandle }) => {
    supervisorHandle = sessionHandle;
    return { recording: true, close: async () => ({ cleanup: 'complete' }), runChild: async (_argv, input) => {
      const envelope = JSON.parse(input);
      inputs.push(envelope);
      return guardExit({ decision: 'allow' });
    } };
  };
  const deps = { apply: async () => published, supervise };
  await hook(p, { nativeEvent: 'Stop', body: normalStop(), deps });
  assert.equal(inputs.length, 2);
  assert.ok(supervisorHandle);
  assert.deepEqual(inputs[1].sessionHandle, supervisorHandle);
  assert.ok(Number.isSafeInteger(inputs[1].deliveryDeadline));
  assert.equal(Object.hasOwn(inputs[0], 'sessionHandle'), false);
  assert.equal(Object.hasOwn(inputs[0], 'deliveryDeadline'), false);
  for (const body of [
    normalStop(true), JSON.stringify({ session_id: 'sess', cwd: CWD }),
  ]) {
    inputs.length = 0;
    assert.equal((await hook(p, { nativeEvent: 'Stop', body, deps })).stdout, '');
    assert.deepEqual(inputs.map((e) => e.subscriber), ['required']);
  }
  inputs.length = 0;
  const invalid = await hook(p, { nativeEvent: 'Stop', body: normalStop('invalid'), deps });
  assert.match(JSON.parse(invalid.stdout).reason, /invalid stop flag/);
  assert.deepEqual(inputs, []);
  await hook(p, { nativeEvent: 'StopFailure', body: normalStop(), deps });
  await hook(p, { nativeEvent: 'SessionEnd', body: normalStop(), deps });
  assert.deepEqual(inputs, []);
});

test('addressed Stop failure abstains; every mandatory denial or error keeps its precedence', async (t) => {
  const p = await tempPaths(t);
  await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  const mandatory = (name) => strip(guard(name, 'allow', { kinds: ['turn-end'], harnesses: ['claude-code'] }));
  for (const verdict of ['alone', 'allow', 'deny', 'error']) {
    await writeSubscribers(p, [...(verdict === 'alone' ? [] : [mandatory('first'), mandatory('second')]), addressedStop], { searchPath });
    for (const failure of ['reject', 'invalid', 'timeout', 'exit', 'cleanup', 'supervisor', 'success']) {
      const seen = [];
      const result = await hook(p, { nativeEvent: 'Stop', body: normalStop(), deps: {
        apply: async () => published,
        run: async (_argv, input) => {
          const { subscriber } = JSON.parse(input);
          seen.push(subscriber);
          if (subscriber === 'first' && verdict === 'deny') return guardExit({ decision: 'deny', reason: 'Required reason' });
          if (subscriber === 'first' && verdict === 'error') return guardExit({}, { exitCode: 3 });
          if (subscriber !== 'addressed') return guardExit({ decision: 'allow' });
          if (failure === 'reject') throw relayError('EXECUTABLE_NOT_FOUND', 'fixture cannot launch');
          if (failure === 'invalid') return guardExit(null);
          if (failure === 'timeout') return guardExit({}, { status: 'timeout' });
          if (failure === 'exit') return guardExit({}, { exitCode: 6 });
          if (failure === 'cleanup') return guardExit({}, { cleanup: 'failed' });
          if (failure === 'supervisor') return guardExit({}, { status: 'supervisor-failed' });
          return guardExit({ decision: 'deny', reason: 'Addressed reason' });
        },
      } });
      assert.deepEqual(seen, verdict === 'alone' ? ['addressed'] : ['first', 'second', 'addressed'], `${verdict}/${failure}`);
      if (verdict === 'deny') assert.deepEqual(JSON.parse(result.stdout), { decision: 'block', reason: 'Required reason' });
      else if (verdict === 'error') assert.match(JSON.parse(result.stdout).reason, /guard first exited 3/);
      else if (failure === 'success') assert.deepEqual(JSON.parse(result.stdout), { decision: 'block', reason: 'Addressed reason' });
      else {
        assert.deepEqual([result.exitCode, result.stdout], [0, '']);
        assert.match(result.stderr, /ADDRESSED_DELIVERY_FAILED/);
      }
    }
  }
});

test('addressed Stop uses one socket deadline and an earlier denial leaves the attempt unconfirmed', async (t) => {
  const p = await tempPaths(t);
  await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
  const home = join(p.stateDir, 'home');
  await mkdir(home);
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  // Allow cold Node startup on a busy host. The slow server still receives a bounded query.
  const realStop = { ...addressedStop, timeoutMs: 3000 };
  const deps = { env: { PATH: searchPath.join(':'), HOME: home, USER: 'fixture',
    RELAY_STATE_DIR: p.stateDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    apply: async () => published };
  const stop = () => hook(p, { nativeEvent: 'Stop', body: normalStop(), deps });
  const socketPath = join(p.stateDir, 'serve.sock');

  await writeSubscribers(p, [realStop], { searchPath });
  const absent = await stop();
  assert.deepEqual([absent.exitCode, absent.stdout], [0, '']);
  assert.match(absent.stderr, /ADDRESSED_DELIVERY_FAILED: addressed Stop UNAVAILABLE/);

  const ops = createProcessOps();
  const recipient = { agentId: 'claude-code:sess', process: ops.handleOf(process.pid) };
  const rows = addressedRegistry(recipient);
  Object.assign(rows[recipient.agentId], { cwd: CWD, repoRoot: null, remote: null, projectKey: CWD, project: 'fixture',
    state: 'working', updatedAt: Date.now() });
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 1, agents: rows }), { mode: 0o600 });

  const malformed = net.createServer((conn) => conn.on('data', () => conn.end('null\n')));
  await new Promise((resolve) => malformed.listen(socketPath, resolve));
  try {
    const bad = await stop();
    assert.deepEqual([bad.exitCode, bad.stdout], [0, '']);
    assert.match(bad.stderr, /ADDRESSED_DELIVERY_FAILED: addressed Stop INVALID_REPLY/);
  } finally { await new Promise((resolve) => malformed.close(resolve)); }

  const connections = new Set();
  let requests = 0;
  const slowServer = net.createServer((conn) => {
    connections.add(conn);
    conn.on('close', () => connections.delete(conn));
    conn.on('data', () => { requests++; });
  });
  await new Promise((resolve) => slowServer.listen(socketPath, resolve));
  try {
    const started = performance.now();
    const late = await stop();
    assert.ok(performance.now() - started < 7000, 'the late query must not consume the outer budget');
    assert.equal(requests, 1);
    assert.deepEqual([late.exitCode, late.stdout], [0, '']);
    assert.match(late.stderr, /ADDRESSED_DELIVERY_FAILED: addressed Stop DEADLINE/);
  } finally {
    for (const conn of connections) conn.destroy();
    await new Promise((resolve) => slowServer.close(resolve));
  }

  const { q, sender } = addressedQuestion({ createdAt: Date.now(), to: { kind: 'agent', agentId: 'claude-code:sess' },
    body: { expiresAt: Date.now() + 60_000, items: [{ id: 'msg', header: 'Question', prompt: 'PRIVATE_PROSE', type: 'text',
      options: [], allowOther: false, recommended: null, maxLength: null }] } });
  const { inbox } = await openInbox({ stateDir: p.stateDir, addressedAdmission: true,
    readAgents: async () => addressedRegistry({ ...sender, process: HANDLE }, recipient),
    processOps: { probe: () => ({ status: 'alive' }) } });
  const service = await serveSocket({ inbox, socketPath, processOps: ops, log: () => {} });
  t.after(() => service.close());
  await inbox.addressed.submit(sender, recipient, q);
  const originalProcess = rows[recipient.agentId].process;
  rows[recipient.agentId].process = { ...originalProcess, start: '1' };
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 2, agents: rows }), { mode: 0o600 });
  const mismatched = await stop();
  assert.deepEqual([mismatched.exitCode, mismatched.stdout], [0, '']);
  assert.equal((await inbox.addressed.status(sender, q.id)).entry.route.addressed.attemptedAt, null);
  rows[recipient.agentId].process = originalProcess;
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 3, agents: rows }), { mode: 0o600 });
  const mandatory = strip(guard('required', 'deny', { kinds: ['turn-end'], harnesses: ['claude-code'] }));
  await writeSubscribers(p, [mandatory, realStop], { searchPath });
  const blocked = await stop();
  assert.deepEqual(JSON.parse(blocked.stdout), { decision: 'block', reason: 'denied by fixture' });
  const result = await inbox.addressed.status(sender, q.id);
  assert.equal(result.routeEvidence.disposition, 'delivery attempted, display unconfirmed');
  assert.equal(result.entry.route.addressed.receivedAt, null);
  await writeSubscribers(p, [realStop], { searchPath });
  const delivered = await stop();
  assert.equal(JSON.parse(delivered.stdout).decision, 'block');
  assert.ok(delivered.stdout.includes(q.id));
  assert.ok(delivered.stdout.includes(sender.agentId));
  assert.ok(!delivered.stdout.includes('PRIVATE_PROSE'));
  await inbox.addressed.receive(recipient, q.id, 'r1');
  assert.equal((await stop()).stdout, '');
});

test('a missing optional budget or failed supervisor close cannot override mandatory outcomes', async (t) => {
  const p = await tempPaths(t);
  await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  const required = strip(guard('required', 'deny', { kinds: ['turn-end'], harnesses: ['claude-code'], timeoutMs: 200 }));
  await writeSubscribers(p, [required, addressedStop], { searchPath });
  const calls = [];
  const run = async (_argv, input) => {
    const { subscriber } = JSON.parse(input);
    calls.push(subscriber);
    return guardExit({ decision: 'deny', reason: 'mandatory hold' });
  };
  const tight = await hook(p, { nativeEvent: 'Stop', body: normalStop(), outerMs: 4000, deps: { apply: async () => published, run } });
  assert.deepEqual(calls, ['required']);
  assert.deepEqual(JSON.parse(tight.stdout), { decision: 'block', reason: 'mandatory hold' });

  await writeSubscribers(p, [addressedStop, strip(observer('refresh', 'allow', { kinds: ['turn-end'] }))], { searchPath });
  const after = [];
  let supervisors = 0;
  const supervise = async () => {
    const instance = ++supervisors;
    return { recording: true, close: async () => ({ cleanup: instance === 1 ? 'failed' : 'complete' }),
      runChild: async (_argv, input) => {
        const { subscriber } = JSON.parse(input);
        after.push(subscriber);
        return subscriber === 'addressed' ? guardExit({ decision: 'deny', reason: 'addressed candidate' }) : guardExit({ decision: 'allow' });
      } };
  };
  const closing = await hook(p, { nativeEvent: 'Stop', body: normalStop(), deps: { supervise, apply: async () => { after.push('publication'); return published; } } });
  assert.deepEqual([closing.exitCode, closing.stdout], [0, '']);
  assert.match(closing.stderr, /CONTAINMENT_FAILED/);
  assert.deepEqual(after, ['addressed', 'publication', 'refresh']);
  assert.equal(supervisors, 2);
});
