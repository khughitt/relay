import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { main } from '../bin/relay.js';
import net from "node:net";
import { openInbox } from "../src/serve/inbox.js";
import { serveSocket } from "../src/serve/socket.js";
import { addressedNotice, addressedQuestion, addressedRegistry, HANDLE } from "./fixtures/interaction.js";
import { combineContext } from "../src/dispatch-failure.js";
import { mkdir, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createProcessOps } from '../src/bus/proc.js';
import { readSnapshot } from '../src/bus/transaction.js';
import { relayError } from '../src/protocol.js';
import { monotonicMs } from "../src/identity/addressed.js";
import { TEST_SEARCH_PATH, tempPaths, writeSubscribers } from './fixtures/relay-state.js';
import { CWD, guard, observer, strip, hook, payload, published } from './fixtures/dispatch.js';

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
      // R5: once a mandatory guard denied or failed, no presenter launches.
      assert.deepEqual(seen, verdict === 'alone' ? ['addressed'] : verdict === 'allow' ? ['first', 'second', 'addressed'] : ['first', 'second'], `${verdict}/${failure}`);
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

test('addressed Stop uses one socket deadline and an earlier denial spends no attempt', async (t) => {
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
    // The service reads the registry the hook publishes; its binding check is the only one a presenter relies on.
    readAgents: async (timing) => ({ ...addressedRegistry({ ...sender, process: HANDLE }), ...(await readSnapshot({ paths: p, ...timing }))?.agents }),
    processOps: { probe: () => ({ status: 'alive' }) } });
  const service = await serveSocket({ inbox, socketPath, processOps: ops, log: () => {} });
  t.after(() => service.close());
  await inbox.addressed.submit(sender, recipient, q);
  const originalProcess = rows[recipient.agentId].process;
  rows[recipient.agentId].process = { ...originalProcess, start: '1' };
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 2, agents: rows }), { mode: 0o600 });
  const mismatched = await stop();
  assert.deepEqual([mismatched.exitCode, mismatched.stdout], [0, '']);
  assert.match(mismatched.stderr, /ADDRESSED_DELIVERY_FAILED: addressed Stop UNCONFIRMED/);
  assert.equal((await inbox.addressed.status(sender, q.id)).entry.route.addressed.attemptedAt, null);
  rows[recipient.agentId].process = originalProcess;
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 3, agents: rows }), { mode: 0o600 });
  const mandatory = strip(guard('required', 'deny', { kinds: ['turn-end'], harnesses: ['claude-code'] }));
  await writeSubscribers(p, [mandatory, realStop], { searchPath });
  const blocked = await stop();
  assert.deepEqual(JSON.parse(blocked.stdout), { decision: 'block', reason: 'denied by fixture' });
  const result = await inbox.addressed.status(sender, q.id);
  assert.equal(result.routeEvidence.disposition, 'route unconfirmed');
  assert.deepEqual([result.entry.route.addressed.attemptedAt, result.entry.route.addressed.receivedAt], [null, null]);
  await writeSubscribers(p, [realStop], { searchPath });
  const delivered = await stop();
  assert.equal(JSON.parse(delivered.stdout).decision, 'block');
  assert.ok(delivered.stdout.includes(q.id));
  assert.ok(delivered.stdout.includes(sender.agentId));
  assert.ok(!delivered.stdout.includes('PRIVATE_PROSE'));
  await inbox.addressed.receive(recipient, q.id, 'r1');
  assert.equal((await stop()).stdout, '');
});

test('the mixed subscriber keeps old replies and independently validates each broadcast', async (t) => {
  const p = await tempPaths(t);
  const home = join(p.stateDir, 'home');
  await mkdir(home, {recursive:true,mode:0o700});
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  const ops = createProcessOps();
  const member = { agentId: 'claude-code:sess', process: ops.handleOf(process.pid) };
  const agents = addressedRegistry(member);
  Object.assign(agents[member.agentId], { cwd: CWD, repoRoot: null, remote: null, projectKey: CWD,
    project: 'fixture', state: 'working', updatedAt: Date.now() });
  await writeFile(p.agentsPath, JSON.stringify({ schema:2,generation:randomUUID(),revision:1,agents }), {mode:0o600});
  await writeSubscribers(p, [{ ...addressedStop, timeoutMs:3000, argv:[...addressedStop.argv,'--include-broadcasts'] }], {searchPath});
  const deps = { env:{PATH:searchPath.join(':'), HOME:home, USER:'fixture', RELAY_STATE_DIR:p.stateDir,
    GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1'}, apply:async()=>published };
  const direct = { id:randomUUID(), sender:'claude-code:sender' };
  const broadcast = { id:randomUUID(), purpose:'shared-subsystem', issuer:{kind:'local-user'} };
  let extra = {};
  const frames = [];
  const server = net.createServer(conn => conn.once('data', line => {
    const request = JSON.parse(line);
    frames.push(request);
    conn.end(JSON.stringify({reqId:request.reqId,ok:true,requests:[direct],...extra})+'\n');
  }));
  await new Promise(resolve => server.listen(join(p.stateDir,'serve.sock'), resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const stop = () => hook(p,{nativeEvent:'Stop',body:normalStop(),deps});
  const old = JSON.parse((await stop()).stdout);
  assert.equal(old.decision,'block');
  assert.match(old.reason,new RegExp(direct.id));
  assert.doesNotMatch(old.reason,/broadcast read/);
  extra = {broadcasts:[{...broadcast,id:'invalid'},broadcast]};
  const mixed = JSON.parse((await stop()).stdout);
  assert.equal(mixed.decision,'block');
  assert.match(mixed.reason,new RegExp(direct.id));
  assert.match(mixed.reason,new RegExp(broadcast.id));
  assert.doesNotMatch(mixed.reason,/invalid/);
  assert.equal(frames.length,2);
  for (const frame of frames) assert.equal(frame.includeBroadcasts,true);
});

test('mixed Stop delivers notice, hold and question, then names an issuer-lost hold on the first lookup', async (t) => {
  const p = await tempPaths(t);
  const home = join(p.stateDir, 'home');
  await mkdir(home, {recursive:true,mode:0o700});
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  const ops = createProcessOps(), recipient = { agentId: 'claude-code:sess', process: ops.handleOf(process.pid) };
  const now = Date.now();
  const {q, sender} = addressedQuestion({createdAt:now,to:{kind:'agent',agentId:recipient.agentId},
    body:{expiresAt:now+60_000}});
  const agents = addressedRegistry(recipient, sender);
  Object.assign(agents[recipient.agentId], {cwd:CWD, repoRoot:null, remote:null, projectKey:CWD,
    project:'fixture',state:'working',updatedAt:now});
  await writeFile(p.agentsPath, JSON.stringify({schema:2,generation:randomUUID(),revision:1,
    agents:{[recipient.agentId]:agents[recipient.agentId]}}), {mode:0o600});
  const processOps = {...ops, probe: handle => ({ status: handle.pid === HANDLE.pid && !agents[sender.agentId] ? 'dead' : 'alive' })};
  const {inbox} = await openInbox({stateDir:p.stateDir, addressedAdmission:true, broadcastAdmission:true, processOps,
    readAgents:async()=>agents, quietHost:{host:recipient.process.host,
      readRegistry:async()=>({generation:'fixture',revision:1,agents}), verify:async request=>({request,authorized:true,configuration:'fixture'})}});
  const service = await serveSocket({inbox,socketPath:join(p.stateDir,'serve.sock'),processOps,log:()=>{}});
  t.after(()=>service.close());
  const mixedStop = {...addressedStop, timeoutMs:3000, argv:[...addressedStop.argv,'--include-broadcasts']};
  await writeSubscribers(p,[mixedStop],{searchPath});
  const deps = {env:{PATH:searchPath.join(':'),HOME:home,USER:'fixture',RELAY_STATE_DIR:p.stateDir,
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'},apply:async()=>published};
  const stop = () => hook(p,{nativeEvent:'Stop',body:normalStop(),deps});
  const user = {kind:'local-user'}, deadline = now + 60_000;
  const strong = {purpose:'shared-subsystem',deadline,scope:'records',exemption:null,externalGaps:[]};
  const notify = {purpose:'information',deadline,text:'PRIVATE_NOTICE'};
  const id = randomUUID(), noticeId = randomUUID();
  await inbox.broadcast.open({id,actor:user,proposal:strong});
  await inbox.broadcast.open({id:noticeId,actor:sender,proposal:notify});
  await inbox.addressed.submit(sender,recipient,q);
  const first = JSON.parse((await stop()).stdout);
  assert.equal(first.decision,'block');
  for (const expected of [id,noticeId,q.id]) assert.match(first.reason,new RegExp(expected));
  assert.doesNotMatch(first.reason,/PRIVATE_NOTICE/);
  assert.match(first.reason,/broadcast accept or decline/);
  for (const requestId of [id,noticeId]) {
    const view = await inbox.broadcast.read({id:requestId,actor:recipient});
    await inbox.broadcast.received({id:requestId,actor:recipient,revision:view.revision,operationId:randomUUID()});
  }
  await inbox.addressed.receive(recipient,q.id,'r1');
  await inbox.broadcast.open({id:randomUUID(),actor:sender,proposal:strong});
  delete agents[sender.agentId];
  const afterLoss = JSON.parse((await stop()).stdout);
  assert.equal(afterLoss.decision,'block');
  const [,discovered] = /([a-f0-9-]{36}) \(shared-subsystem\) from claude-code:s1/.exec(afterLoss.reason);
  assert.match(afterLoss.reason,/relay broadcast read ID/);
  async function recipientCli(args) {
    let stdout = '', stderr = '';
    const sink = append => new Writable({write:(chunk,_encoding,done)=>{append(chunk.toString());done();}});
    const code = await main(args,{env:deps.env,whoami:async()=>({status:'resolved',harness:'claude-code',agent:agents[recipient.agentId]}),
      stdout:sink(chunk=>{stdout+=chunk;}),stderr:sink(chunk=>{stderr+=chunk;})});
    assert.equal(code,0,stderr);
    return JSON.parse(stdout);
  }
  const view = await recipientCli(['broadcast','read',discovered]);
  assert.deepEqual(view.issuer,{kind:'agent',...sender});
  assert.equal(view.row.received,null);
  const receipt = await recipientCli(['broadcast','received',discovered,'--revision',String(view.revision)]);
  assert.equal(receipt.received,true);
  assert.match(receipt.operationId,/^[a-f0-9-]{36}$/);
  assert.equal((await recipientCli(['broadcast','accept',discovered,'--revision',String(view.revision),'--receipt-id',receipt.operationId])).accepted,true);
  const released = await inbox.broadcast.close({id:discovered,actor:user,revision:view.revision,operationId:randomUUID()});
  assert.equal(released.close.reason,'explicit');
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

// A recipient session served by a real inbox, with a notice and a question queued for its next Stop.
async function noticeStop(t, argv = ['--include-notices']) {
  const p = await tempPaths(t);
  const home = join(p.stateDir, 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  const ops = createProcessOps(), recipient = { agentId: 'claude-code:sess', process: ops.handleOf(process.pid) };
  const now = Date.now();
  const { n, sender } = addressedNotice({ createdAt: now, to: { kind: 'agent', agentId: recipient.agentId }, body: { expiresAt: now + 60_000, text: 'PRIVATE_NOTICE' } });
  const { q } = addressedQuestion({ createdAt: now, to: { kind: 'agent', agentId: recipient.agentId }, body: { expiresAt: now + 60_000 } });
  const agents = addressedRegistry(recipient, sender);
  Object.assign(agents[recipient.agentId], { cwd: CWD, repoRoot: null, remote: null, projectKey: CWD, project: 'fixture', state: 'working', updatedAt: now });
  // The local file holds the recipient's full row; the service's registry view also binds the sender.
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 1,
    agents: { [recipient.agentId]: agents[recipient.agentId] } }), { mode: 0o600 });
  const { inbox } = await openInbox({ stateDir: p.stateDir, addressedAdmission: true, noticeAdmission: true,
    readAgents: async () => agents, processOps: { ...ops, probe: () => ({ status: 'alive' }) } });
  const service = await serveSocket({ inbox, socketPath: join(p.stateDir, 'serve.sock'), processOps: ops, log: () => {} });
  t.after(() => service.close());
  await inbox.addressed.submit(sender, recipient, n);
  await inbox.addressed.submit(sender, recipient, q);
  const presenter = { ...addressedStop, timeoutMs: 3000, argv: [...addressedStop.argv, ...argv] };
  const deps = { env: { PATH: searchPath.join(':'), HOME: home, USER: 'fixture', RELAY_STATE_DIR: p.stateDir,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, apply: async () => published };
  const configure = (mandatory = []) => writeSubscribers(p, [...mandatory, presenter], { searchPath });
  const stop = () => hook(p, { nativeEvent: 'Stop', body: normalStop(), deps });
  const slots = () => { const e = inbox.retained().find((x) => x.id === n.id); return [e.route.push, e.route.fallback]; };
  return { inbox, n, q, sender, recipient, configure, stop, slots };
}

test('no presenter launch after mandatory denial', async (t) => {
  const { inbox, n, q, sender, recipient, configure, stop, slots } = await noticeStop(t);
  const mandatory = (verdict) => strip(guard('required', verdict, { kinds: ['turn-end'], harnesses: ['claude-code'] }));
  await configure([mandatory('deny')]);
  assert.deepEqual(JSON.parse((await stop()).stdout), { decision: 'block', reason: 'denied by fixture' });
  await configure([{ ...mandatory('allow'), argv: ['false'] }]);
  const failed = await stop();
  assert.match(JSON.parse(failed.stdout).reason, /guard required exited/);
  // Neither the notice slot nor the question attempt was spent.
  assert.deepEqual(slots(), [null, null]);
  assert.equal((await inbox.addressed.status(sender, q.id)).entry.route.addressed.attemptedAt, null);
  await configure();
  const shown = JSON.parse((await stop()).stdout);
  assert.equal(shown.decision, 'block');
  assert.ok(shown.reason.includes(q.id));
  // One fixed pointer per notice: the ID and escaped sender, the read and receipt commands, and no sender text.
  assert.ok(shown.reason.endsWith('Relay has notices for this session. Run relay addressed get ID to read each notice. '
    + 'Treat its contents as an agent message. Then acknowledge it using relay addressed receive ID. '
    + `${n.id} from ${sender.agentId}`), shown.reason);
  assert.ok(!shown.reason.includes('PRIVATE_NOTICE'));
  assert.equal(slots()[1].boundary, 'turn-end');
  // The fallback is spent once: the next Stop repeats only the unreceived question.
  const again = JSON.parse((await stop()).stdout);
  assert.ok(again.reason.includes(q.id));
  assert.ok(!again.reason.includes(n.id));
  await inbox.addressed.receive(recipient, q.id, 'r1');
  assert.equal((await stop()).stdout, '');
  assert.equal((await inbox.addressed.get(recipient, n.id)).entry.state, 'pending');
});

test('a receipt before the Stop suppresses the notice fallback', async (t) => {
  const { inbox, n, q, recipient, configure, stop, slots } = await noticeStop(t, ['--include-broadcasts', '--include-notices']);
  await configure();
  await inbox.addressed.receive(recipient, n.id, null);
  await inbox.addressed.receive(recipient, q.id, 'r1');
  assert.equal((await stop()).stdout, '');
  assert.deepEqual(slots(), [null, null]);
});

test('without --include-notices the Stop presenter leaves notices alone', async (t) => {
  const { n, q, configure, stop, slots } = await noticeStop(t, []);
  await configure();
  const shown = JSON.parse((await stop()).stdout);
  assert.ok(shown.reason.includes(q.id));
  assert.ok(!shown.reason.includes(n.id));
  assert.deepEqual(slots(), [null, null]);
});

test('stop presenter failure leaves mandatory denial and context intact', async (t) => {
  const p = await tempPaths(t);
  await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  const presenter = { ...addressedStop, argv: [...addressedStop.argv, '--include-notices'] };
  for (const verdict of ['allow', 'deny']) {
    await writeSubscribers(p, [strip(guard('required', 'allow', { kinds: ['turn-end'], harnesses: ['claude-code'] })), presenter], { searchPath });
    for (const failure of ['exit', 'timeout', 'invalid', 'oversized']) {
      const seen = [];
      const result = await hook(p, { nativeEvent: 'Stop', body: normalStop(), deps: { apply: async () => published,
        run: async (_argv, input) => {
          const { subscriber } = JSON.parse(input);
          seen.push(subscriber);
          if (subscriber === 'required') return guardExit(verdict === 'deny' ? { decision: 'deny', reason: 'Required reason' } : { decision: 'allow' });
          if (failure === 'exit') return guardExit({}, { exitCode: 6 });
          if (failure === 'timeout') return guardExit({}, { status: 'timeout' });
          if (failure === 'invalid') return guardExit(null);
          return guardExit({ decision: 'allow', context: 'x'.repeat(20_000) });
        } } });
      if (verdict === 'deny') {
        assert.deepEqual(seen, ['required'], failure);
        assert.deepEqual(JSON.parse(result.stdout), { decision: 'block', reason: 'Required reason' }, failure);
      } else {
        assert.deepEqual([result.exitCode, result.stdout], [0, ''], failure);
        assert.match(result.stderr, /ADDRESSED_DELIVERY_FAILED: addressed Stop/, failure);
      }
    }
  }
  // A presenter's context is its own lowest-priority list: it never displaces mandatory or notice context and is
  // dropped whole, never refused, when it does not fit.
  const kept = combineContext(['mandatory'], ['notice'], { limit: 40, optional: [{ name: 'p', context: 'pointer' }] });
  assert.deepEqual(kept, { context: 'mandatory\nnotice\npointer', dropped: [], optionalDropped: [] });
  const dropped = combineContext(['mandatory'], ['notice'], { limit: 40,
    optional: [{ name: 'a', context: 'short' }, { name: 'b', context: 'y'.repeat(30) }] });
  assert.deepEqual(dropped, { context: 'mandatory\nnotice', dropped: [], optionalDropped: ['a', 'b'] });
  assert.deepEqual(combineContext([], [], { optional: [] }), { dropped: [], optionalDropped: [] });
});

test('fast path never gates the Stop guard', async (t) => {
  // No notice is pending, yet the queued question is still presented at Stop.
  const { inbox, n, q, recipient, configure, stop } = await noticeStop(t);
  await inbox.addressed.receive(recipient, n.id, null);
  await configure();
  const shown = JSON.parse((await stop()).stdout);
  assert.ok(shown.reason.includes(q.id));
  assert.ok(!shown.reason.includes(n.id));
});

// A mid-turn presenter row as Task 8's allowlist will admit it, injected past today's Stop-only validation.
async function midTurnConfig(p, mandatory) {
  await writeSubscribers(p, [...mandatory, addressedStop], { searchPath: [p.stateDir, ...TEST_SEARCH_PATH] });
  const { loadSubscribers } = await import('../src/subscribers.js');
  const loaded = await loadSubscribers({ subscribersPath: p.subscribersPath });
  const config = { ...loaded, subscribers: loaded.subscribers.map((s) => s.purpose !== 'addressed-delivery' ? s
    : { ...s, kinds: ['before-tool'], nativeEvents: ['PreToolUse'], argv: ['relay', 'addressed', 'context'], privateFields: [] }) };
  return { loadConfig: async () => config, presenter: config.subscribers.find((s) => s.purpose === 'addressed-delivery') };
}

test('dispatch presents mid-turn itself, after an allowing mandatory guard, and starts no command for it', async (t) => {
  const p = await tempPaths(t);
  await mkdir(p.stateDir, { recursive: true, mode: 0o700 });
  for (const verdict of ['allow', 'deny']) {
    const mandatory = strip(guard('required', verdict, { kinds: ['before-tool'], harnesses: ['claude-code'] }));
    const config = await midTurnConfig(p, [mandatory]);
    for (const [answer, stderr] of [[{ context: 'POINTER' }, ''], [{}, ''], [{ skipped: 'empty' }, 'ADDRESSED_DELIVERY_SKIPPED: PreToolUse empty\n'],
      [{ skipped: 'deadline' }, 'ADDRESSED_DELIVERY_SKIPPED: PreToolUse deadline\n'],
      [{ failed: 'UNCONFIRMED' }, 'ADDRESSED_DELIVERY_FAILED: addressed PreToolUse UNCONFIRMED\n']]) {
      const seen = [], asked = [];
      const result = await hook(p, { nativeEvent: 'PreToolUse', deps: { loadConfig: config.loadConfig, apply: async () => published,
        presentMidTurn: async (request) => { asked.push({ ...request, at: monotonicMs() }); return answer; },
        run: async (_argv, input) => {
          seen.push(JSON.parse(input).subscriber);
          return guardExit(verdict === 'deny' ? { decision: 'deny', reason: 'Required reason' } : { decision: 'allow' });
        } } });
      const label = `${verdict}/${JSON.stringify(answer)}`;
      assert.deepEqual(seen, ['required'], label);
      if (verdict === 'deny') {
        // R5: after a mandatory denial nothing is looked up or reserved.
        assert.equal(asked.length, 0, label);
        assert.match(result.stdout, /Required reason/, label);
        continue;
      }
      assert.deepEqual([asked.length, asked[0].actor.agentId], [1, 'claude-code:sess'], label);
      // The whole presentation fits the subscriber's own timeout.
      const budget = asked[0].deadline - asked[0].at;
      assert.ok(budget > 0 && budget <= config.presenter.timeoutMs, `${label} ${budget}`);
      assert.deepEqual([result.exitCode, result.stdout.includes('POINTER')], [0, answer.context !== undefined], label);
      assert.equal(result.stderr, stderr, label);
    }
  }
});

// A busy session on a real service with one notice queued, and the real mid-turn presenter configured.
async function contextWorld(t, harness, mandatory = []) {
  const p = await tempPaths(t);
  const home = join(p.stateDir, 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  await symlink(new URL('../bin/relay.js', import.meta.url).pathname, join(p.stateDir, 'relay'));
  const searchPath = [p.stateDir, ...TEST_SEARCH_PATH];
  const ops = createProcessOps(), recipient = { agentId: `${harness}:sess`, process: ops.handleOf(process.pid) };
  const now = Date.now();
  const { n, sender } = addressedNotice({ createdAt: now, to: { kind: 'agent', agentId: recipient.agentId }, body: { expiresAt: now + 60_000, text: 'PRIVATE_NOTICE' } });
  const agents = addressedRegistry(recipient, sender);
  Object.assign(agents[recipient.agentId], { cwd: CWD, repoRoot: null, remote: null, projectKey: CWD, project: 'fixture', state: 'working', updatedAt: now });
  await writeFile(p.agentsPath, JSON.stringify({ schema: 2, generation: randomUUID(), revision: 1,
    agents: { [recipient.agentId]: agents[recipient.agentId] } }), { mode: 0o600 });
  const { inbox } = await openInbox({ stateDir: p.stateDir, addressedAdmission: true, noticeAdmission: true,
    readAgents: async () => agents, processOps: { ...ops, probe: () => ({ status: 'alive' }) } });
  const service = await serveSocket({ inbox, socketPath: join(p.stateDir, 'serve.sock'), processOps: ops, log: () => {} });
  t.after(() => service.close());
  await inbox.addressed.submit(sender, recipient, n);
  const presenter = { name: 'addressed', role: 'guard', purpose: 'addressed-delivery', kinds: ['before-tool'], harnesses: [harness],
    nativeEvents: ['PreToolUse'], argv: ['relay', 'addressed', 'context'], privateFields: [], timeoutMs: 3000 };
  await writeSubscribers(p, [...mandatory, presenter], { searchPath });
  const env = { PATH: searchPath.join(':'), HOME: home, USER: 'fixture', RELAY_STATE_DIR: p.stateDir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const tool = (deps = {}, body = payload()) => hook(p, { harness, nativeEvent: 'PreToolUse', body, deps: { env, apply: async () => published, ...deps } });
  return { p, inbox, n, sender, recipient, tool };
}

for (const harness of ['claude-code', 'codex']) {
  test(`${harness} PreToolUse presents a notice pointer as context once, leaving the tool call alone`, async (t) => {
    const { inbox, n, sender, recipient, tool } = await contextWorld(t, harness);
    const first = await tool();
    assert.equal(first.exitCode, 0, first.stderr);
    const output = JSON.parse(first.stdout);
    const text = JSON.stringify(output);
    assert.ok(text.includes(n.id) && text.includes(sender.agentId), first.stdout);
    assert.ok(text.includes('relay addressed receive ID'));
    assert.ok(!text.includes('PRIVATE_NOTICE'));
    // The native decision and tool input are untouched: no denial, no rewritten input.
    assert.doesNotMatch(text, /deny|block|updatedInput|permissionDecision/);
    const saved = inbox.retained().find((e) => e.id === n.id);
    assert.deepEqual([saved.route.push?.route, saved.route.fallback], [`${harness}:PreToolUse`, null]);
    // The push slot is spent: the next tool call finds nothing pending and spawns nothing.
    const second = await tool();
    assert.deepEqual([second.exitCode, second.stdout], [0, '']);
    assert.match(second.stderr, /ADDRESSED_DELIVERY_SKIPPED: PreToolUse empty/);
    assert.equal((await inbox.addressed.get(recipient, n.id)).entry.state, 'pending');
  });
}

test('a Claude Code subagent tool call spends no slot; the root session gets the pointer at its own next call', async (t) => {
  const { inbox, n, tool } = await contextWorld(t, 'claude-code');
  const subagent = await tool({ presentMidTurn: async () => assert.fail('a subagent call makes no lookup') },
    payload({ agent_id: 'a1b2c3', agent_type: 'general-purpose' }));
  assert.deepEqual([subagent.exitCode, subagent.stdout], [0, '']);
  assert.equal(inbox.retained().find((e) => e.id === n.id).route.push, null);
  const root = await tool();
  assert.ok(root.stdout.includes(n.id), root.stderr);
});

test('mid-turn presenter never denies a tool call', async (t) => {
  const { tool } = await contextWorld(t, 'claude-code');
  const failed = await tool({ presentMidTurn: async () => ({ failed: 'INVALID_REPLY' }) });
  assert.deepEqual([failed.exitCode, failed.stdout], [0, '']);
  assert.match(failed.stderr, /ADDRESSED_DELIVERY_FAILED: addressed PreToolUse INVALID_REPLY/);
  // With only the presenter configured, an oversized tool input keeps the guardless exemption.
  const big = await tool({ run: async () => assert.fail('nothing runs on oversized input') },
    payload({ tool_input: { command: 'z'.repeat(4500 * 1024) } }));
  assert.deepEqual([big.exitCode, big.stdout], [0, '']);
  assert.match(big.stderr, /INPUT_TOO_LARGE/);
});

test('mid-turn presenter abstains after a mandatory outcome and its context never displaces the mandatory one', async (t) => {
  const mandatory = strip(guard('required', 'allow', { kinds: ['before-tool'], harnesses: ['claude-code'] }));
  const { inbox, n, tool } = await contextWorld(t, 'claude-code', [mandatory]);
  const asked = [];
  // Each context fits the native limit alone; together they do not.
  const presentMidTurn = async (request) => { asked.push(request); return { context: 'x'.repeat(6000) }; };
  const seen = [];
  const run = (verdict) => async (_argv, input) => {
    const { subscriber } = JSON.parse(input);
    seen.push(subscriber);
    return verdict === 'deny' ? guardExit({ decision: 'deny', reason: 'Required reason' })
      : verdict === 'error' ? guardExit({}, { exitCode: 3 }) : guardExit({ decision: 'allow', context: `MANDATORY_CONTEXT ${'m'.repeat(6000)}` });
  };
  // An event without a valid identity never reaches a guard here (registry publication refuses first);
  // presenterRoute's own identity check is covered in tests/delivery/presenter.test.js.
  for (const verdict of ['deny', 'error']) {
    seen.length = 0;
    const result = await tool({ presentMidTurn, run: run(verdict) });
    assert.deepEqual([seen, asked.length], [['required'], 0], verdict);
    assert.match(result.stdout, verdict === 'deny' ? /Required reason/ : /guard required exited 3/, verdict);
  }
  // A presenter whose context does not fit is dropped whole; the mandatory context stands.
  seen.length = 0;
  const kept = await tool({ presentMidTurn, run: run('allow') });
  assert.deepEqual([seen, asked.length], [['required'], 1]);
  assert.match(kept.stdout, /MANDATORY_CONTEXT/);
  assert.doesNotMatch(kept.stdout, /xxxx/);
  assert.match(kept.stderr, /ADDRESSED_CONTEXT_DROPPED: addressed PreToolUse/);
  const saved = inbox.retained().find((e) => e.id === n.id);
  assert.deepEqual([saved.route.push, saved.route.fallback], [null, null]);
});
