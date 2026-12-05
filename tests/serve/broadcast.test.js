import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { createProcessOps } from '../../src/index.js';
import { monotonicMs } from '../../src/identity/addressed.js';
import { openInbox } from '../../src/serve/inbox.js';
import { serveSocket } from '../../src/serve/socket.js';
import { connectSocket } from '../../src/serve/client.js';
import { addressedQuestion, addressedRegistry, HANDLE, OTHER_HANDLE, NOW } from '../fixtures/interaction.js';
import { tempState } from '../fixtures/relay-state.js';

const localUser = { kind: 'local-user' };
const config = 'fixture:v1';
const authorizer = async request => request.call === 'authorize' ? { request, authorized: true, configuration: config } : null;
const proposal = (purpose, extra = {}) => ({
  actor: localUser, id: randomUUID(), proposal: { purpose, deadline: NOW + 10_000,
    ...(purpose === 'information' ? { text: 'Please read this notice.' } : { scope: 'records', exemption: null, externalGaps: [] }) },
  ...extra,
});

async function setup(t, { admission = true, verify = authorizer } = {}) {
  const { stateDir } = await tempState(t);
  const socketPath = join(stateDir, 'serve.sock');
  const { sender, recipient } = addressedQuestion();
  const worker = { agentId: 'codex:worker', process: { ...HANDLE, pid: 9876 } };
  const members = [sender, recipient, worker];
  const agents = addressedRegistry(...members);
  agents[worker.agentId].scope = 'worker';
  const ops = { ...createProcessOps(), probe: handle => ({ status: members.some(member => member.process === handle
    || (member.process.pid === handle.pid && member.process.start === handle.start)) ? 'alive' : 'dead' }) };
  const { inbox } = await openInbox({ stateDir, clock: () => NOW, expectAnswers: () => null, processOps: ops,
    addressedAdmission: true, broadcastAdmission: admission, readAgents: async () => agents,
    quietHost: { host: HANDLE.host, readRegistry: async () => ({ generation: 'fixture', revision: 1, agents }), verify } });
  const server = await serveSocket({ inbox, socketPath, processOps: ops, log: () => {} });
  const conn = await connectSocket(socketPath);
  t.after(async () => { conn.close(); await server.close(); });
  return { conn, agents, sender, recipient, worker, inbox };
}

test('admission covers all broadcast purposes independently of the verifier', async t => {
  const { conn } = await setup(t, { admission: false });
  for (const purpose of ['information', 'shared-subsystem', 'save-for-shutdown']) {
    assert.equal((await conn.request('broadcast.open', proposal(purpose))).error.code, 'ADMISSION_DISABLED');
  }
  const withoutVerifier = await setup(t, { verify: async () => null });
  assert.equal((await withoutVerifier.conn.request('broadcast.open', proposal('information'))).ok, true);
  assert.equal((await withoutVerifier.conn.request('broadcast.open', proposal('shared-subsystem'))).error.code, 'VERIFIER_UNAVAILABLE');
});

test('workers receive only their own private record and retry the same mutation', async t => {
  const { conn, worker, recipient } = await setup(t);
  const open = proposal('shared-subsystem');
  assert.equal((await conn.request('broadcast.open', open)).ok, true);
  const { id } = open;
  const third = { agentId: 'codex:other', process: OTHER_HANDLE };
  assert.equal((await conn.request('broadcast.read', { id, actor: third })).ok, false);
  const read = await conn.request('broadcast.read', { id, actor: worker });
  assert.equal(read.row.agentId, worker.agentId);
  assert.equal(read.rows, undefined);
  assert.equal((await conn.request('get', { id })).error.code, 'NOT_FOUND');
  assert.deepEqual((await conn.request('list')).entries, []);
  const receive = { id, actor: worker, revision: 1, operationId: randomUUID() };
  for (const _ of [0, 1]) assert.equal((await conn.request('broadcast.received', receive)).received, true);
  const decide = { ...receive, receiptId: receive.operationId, operationId: randomUUID(), decision: 'decline', reason: 'Awaiting cleanup.' };
  assert.equal((await conn.request('broadcast.decide', decide)).accepted, false);
  assert.equal((await conn.request('broadcast.decide', { ...decide, actor: recipient })).ok, false);
  assert.equal((await conn.request('broadcast.decide', { ...decide, reason: 'Changed' })).ok, false);
  assert.equal((await conn.request('broadcast.close', { ...receive, actor: recipient })).ok, false);
});

test('opt-in Stop lookup shares one batch and attributes a departed agent issuer', async t => {
  const { conn, agents, sender, recipient, inbox } = await setup(t);
  const hold = proposal('shared-subsystem');
  const notice = proposal('information', { actor: sender });
  assert.equal((await conn.request('broadcast.open', hold)).ok, true);
  assert.equal((await conn.request('broadcast.open', notice)).ok, true);
  const direct = addressedQuestion({ createdAt: NOW, body: { expiresAt: NOW + 10_000 } });
  assert.equal((await conn.request('agent.submit', { actor: sender, recipient, message: direct.q })).ok, true);
  const lookup = () => ({ actor: recipient, deadline: monotonicMs() + 500 });
  const legacy = await conn.request('agent.attempt', lookup());
  assert.deepEqual(legacy.requests, [{ id: direct.q.id, sender: sender.agentId }]);
  assert.equal(Object.hasOwn(legacy, 'broadcasts'), false);
  const mixed = await conn.request('agent.attempt', { ...lookup(), includeBroadcasts: true });
  assert.equal(mixed.requests.length, 1);
  assert.deepEqual(mixed.broadcasts.map(row => row.id), [hold.id, notice.id]);
  delete agents[sender.agentId];
  const received = await conn.request('agent.attempt', { ...lookup(), includeBroadcasts: true });
  const item = received.broadcasts.find(row => row.id === notice.id);
  assert.deepEqual(item.issuer, { kind: 'agent', ...sender });
  assert.equal((await conn.request('broadcast.read', { id: item.id, actor: recipient })).text, notice.proposal.text);
  assert.equal(inbox.get(notice.id), null);
});

test('only the worker, the issuer and local recovery can request its stored verifier binding', async t => {
  const requests = [];
  const { conn, agents, worker, sender, recipient } = await setup(t, { verify: async request => {
    if (request.call === 'authorize') return authorizer(request);
    requests.push(request);
    return null;
  } });
  const open = proposal('shared-subsystem', { actor: sender });
  assert.equal((await conn.request('broadcast.open', open)).ok, true);
  const check = { id: open.id, revision: 1, operationId: randomUUID() };
  assert.equal((await conn.request('broadcast.check', {...check, actor: worker, recipient: null})).ok, true);
  assert.equal((await conn.request('broadcast.check', {...check, actor: recipient, recipient: worker})).ok, false);
  assert.equal((await conn.request('broadcast.check', {...check, actor: worker, recipient: null, verdict: 'held'})).ok, false);
  delete agents[worker.agentId];
  for (const actor of [sender,localUser]) {
    const reply = await conn.request('broadcast.check', {...check, actor, recipient: worker});
    assert.equal(reply.ok, true);
    assert.equal(reply.outcome, 'unknown');
  }
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.deepEqual(request.recipient, worker);
    assert.deepEqual([request.id,request.revision,request.purpose,request.scope], [open.id,1,'shared-subsystem','records']);
  }
});
