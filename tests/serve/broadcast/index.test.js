import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { createProcessOps } from '../../../src/index.js';
import { monotonicMs } from '../../../src/identity/addressed.js';
import { openInbox } from '../../../src/serve/inbox.js';
import { serveSocket } from '../../../src/serve/socket.js';
import { connectSocket } from '../../../src/serve/client.js';
import { addressedQuestion, addressedRegistry, HANDLE, OTHER_HANDLE, NOW, noticeMessage } from '../../fixtures/interaction.js';
import { tempState } from '../../fixtures/relay-state.js';

const localUser = { kind: 'local-user' };
const config = 'fixture:v1';
const authorizer = async request => request.call === 'authorize' ? { request, authorized: true, configuration: config } : null;
const proposal = (purpose, extra = {}) => ({
  actor: localUser, id: randomUUID(), proposal: { purpose, deadline: NOW + 10_000,
    ...(purpose === 'information' ? { text: 'Please read this notice.' } : { scope: 'records', exemption: null, externalGaps: [] }) },
  ...extra,
});

async function setup(t, { admission = true, verify = authorizer, uncertain = new Set(), extra = [], registry = null } = {}) {
  const { stateDir } = await tempState(t);
  const socketPath = join(stateDir, 'serve.sock');
  const { sender, recipient } = addressedQuestion();
  const worker = { agentId: 'codex:worker', process: { ...HANDLE, pid: 9876 } };
  const members = [sender, recipient, worker, ...extra];
  const agents = addressedRegistry(...members);
  agents[worker.agentId].scope = 'worker';
  const ops = { ...createProcessOps(), probe: handle => ({ status: uncertain.has(handle.pid) ? 'unknown' : members.some(member => member.process === handle
    || (member.process.pid === handle.pid && member.process.start === handle.start)) ? 'alive' : 'dead' }) };
  let now = NOW;
  const open = (broadcastAdmission = admission) => openInbox({ stateDir, clock: () => now, expectAnswers: () => null, processOps: ops,
    addressedAdmission: true, broadcastAdmission, readAgents: async () => agents,
    quietHost: { host: HANDLE.host, readRegistry: registry ?? (async () => ({ generation: 'fixture', revision: 1, agents: { ...agents } })), verify } });
  const { inbox } = await open();
  const server = await serveSocket({ inbox, socketPath, processOps: ops, log: () => {} });
  const conn = await connectSocket(socketPath);
  t.after(async () => { conn.close(); await server.close(); });
  return { conn, agents, sender, recipient, worker, inbox, advance: ms => { now += ms; }, now: () => now, reopen: async () => (await open(false)).inbox };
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
    const reply = await conn.request('broadcast.check', {...check, actor, recipient: worker, operationId:randomUUID()});
    assert.equal(reply.ok, true);
    assert.equal(reply.outcome, 'unknown');
  }
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.deepEqual(request.recipient, worker);
    assert.deepEqual([request.id,request.revision,request.purpose,request.scope], [open.id,1,'shared-subsystem','records']);
  }
});

function observed(request, now, patch = {}) {
  return { request, observation: { revision:1, configuration:config, observedAt:now,
    refs:['fixture:tasks-park','fixture:hq-fence'], park:'all', resources:true, handoff:true,
    fence:'sustained', discharged:false, missing:null, ...patch } };
}
const coverage = (request, now, revision=1) => ({ request, coverage:{ revision, observedAt:now, complete:true, refs:['fixture:admission'], gaps:[] } });
const checkRow = (conn, id, actor, revision = 1, recipient = null, operationId = randomUUID()) =>
  conn.request('broadcast.check', { id, actor, revision, recipient, operationId });
const statusOf = (conn, id) => conn.request('broadcast.status', { id, actor:localUser });

async function acceptRow(conn,id,actor) {
  const receiptId = randomUUID();
  const received = await conn.request('broadcast.received', { id, actor, revision:1, operationId:receiptId });
  assert.equal(received.ok, true, JSON.stringify(received.error));
  const decision = await conn.request('broadcast.decide', { id, actor, revision:1, receiptId,
    operationId:randomUUID(), decision:'accept', reason:null });
  assert.equal(decision.ok, true, JSON.stringify(decision.error));
}

test('entry-only fence is incomplete, all-held needs current evidence, and restart revalidates', async t => {
  let entryOnly = true, version = 1;
  const service = await setup(t, { verify: async request => request.call === 'authorize' ? authorizer(request)
    : request.call === 'coverage' ? coverage(request,NOW) : observed(request,NOW,entryOnly
      ? {park:null,resources:false,handoff:false,fence:'entry',missing:'closeout pending'} : {revision:version}) });
  const {conn,sender,recipient,worker,reopen} = service, open = proposal('shared-subsystem');
  assert.equal((await conn.request('broadcast.open',open)).ok,true);
  const id = open.id;
  const first = await checkRow(conn,id,worker);
  assert.equal(first.outcome,'entry-fenced');
  assert.equal((await statusOf(conn,id)).verdict,'incomplete');
  entryOnly = false;
  version++;
  for (const actor of [sender,recipient,worker]) {
    await acceptRow(conn,id,actor);
    assert.equal((await checkRow(conn,id,actor)).outcome,'quiescent');
  }
  const held = await statusOf(conn,id);
  assert.equal(held.verdict,'all-held');
  assert.equal(held.log.at(-1).cause,'acquired');
  const settled = await statusOf(conn,id);
  for (const field of ['seq','updatedAt','log','acquiredAt']) {
    assert.deepEqual(held[field],settled[field],`the acquiring status reports the committed ${field}`);
  }
  assert.equal(held.membershipRevision,1);
  assert.ok(held.rows.every(row => row.received && row.decision && row.parked && row.quiescent));
  const restarted = await reopen();
  const recovered = await restarted.broadcast.status({id,actor:localUser});
  assert.equal(recovered.verdict,'incomplete');
  assert.ok(recovered.rows.every(row => row.quiescent));
  await assert.rejects(restarted.broadcast.open(proposal('information')), { code:'ADMISSION_DISABLED' });
  version++;
  for (const actor of [sender,recipient,worker]) {
    assert.equal((await restarted.broadcast.check({id,actor,revision:1,recipient:null,operationId:randomUUID()})).outcome,'quiescent');
  }
  assert.equal((await restarted.broadcast.status({id,actor:localUser})).verdict,'all-held');
});

test('newer observations survive a delayed failure and a late positive cannot revive a close', { timeout:5000 }, async t => {
  let slow;
  let version = 1;
  const service = await setup(t, { verify: async req => {
    if (req.call === 'authorize') return authorizer(req);
    if (req.call === 'coverage') return coverage(req,NOW);
    if (slow) {
      const outstanding = slow; slow = null;
      outstanding.started.resolve(req);
      return outstanding.reply.promise;
    }
    return observed(req,NOW, {revision:version++});
  } });
  const {conn,worker,sender,recipient,inbox} = service, open = proposal('shared-subsystem');
  assert.equal((await conn.request('broadcast.open',open)).ok,true);
  for (const actor of [worker,sender,recipient]) await acceptRow(conn,open.id,actor);
  try {
    const before = {started:Promise.withResolvers(),reply:Promise.withResolvers()};
    slow = before;
    const pending = inbox.broadcast.check({id:open.id,actor:worker,revision:1,operationId:randomUUID(),recipient:null});
    await before.started.promise;
    assert.equal((await conn.request('notify',{message:noticeMessage()})).ok,true);
    for (const actor of [worker,sender,recipient]) assert.equal((await checkRow(conn,open.id,actor)).outcome,'quiescent');
    before.reply.resolve(null);
    assert.equal((await pending).outcome,'stale');
    assert.equal((await statusOf(conn,open.id)).verdict,'all-held');

    const racing = {started:Promise.withResolvers(),reply:Promise.withResolvers()};
    slow = racing;
    const check = inbox.broadcast.check({id:open.id,actor:worker,revision:1,operationId:randomUUID(),recipient:null});
    const stale = assert.rejects(check,{code:'STALE_HOLD'});
    const frame = await racing.started.promise;
    const closed = await conn.request('broadcast.close',{id:open.id,actor:localUser,revision:1,operationId:randomUUID()});
    assert.equal(closed.close.revision,2);
    racing.reply.resolve(observed(frame,NOW,{revision:version++}));
    await stale;
    assert.equal((await statusOf(conn,open.id)).verdict,'release-requested');
  } finally {
    slow?.reply.resolve(null);
  }
});

test('expiry and late admission keep fences outstanding and close discharges never-acknowledged rows', async t => {
  let version = 1;
  const service = await setup(t, {verify:async request=>request.call==='authorize'?authorizer(request)
    : request.call==='coverage'?coverage(request,service.now()) : observed(request,service.now(),
      request.permitted==='discharge' ? {revision:version++,park:null,resources:false,handoff:false,fence:null,discharged:true}
        : {revision:version++})});
  const {conn,worker,sender,recipient,agents,advance,reopen} = service, open = proposal('save-for-shutdown');
  delete agents[worker.agentId];
  assert.equal((await conn.request('broadcast.open',open)).ok,true);
  await acceptRow(conn,open.id,recipient);
  advance(10_001);
  agents[worker.agentId] = addressedRegistry(worker)[worker.agentId];
  agents[worker.agentId].scope = 'worker';
  const entered = await conn.request('broadcast.enter',{id:open.id,actor:worker,revision:1,scope:'records'});
  assert.equal(entered.registered,true);
  assert.equal(entered.acquisitionEnded,true);
  assert.equal((await checkRow(conn,open.id,recipient)).outcome,'acquisition-expired');
  assert.equal((await statusOf(conn,open.id)).verdict,'incomplete');
  const closed = await conn.request('broadcast.close',{id:open.id,actor:localUser,revision:1,operationId:randomUUID()});
  assert.equal(closed.close.revision,2);
  const restarted = await reopen();
  for (const member of [recipient,worker,sender]) {
    const operationId = randomUUID(), input = {id:open.id,actor:localUser,recipient:member,revision:2,operationId};
    const reply = await restarted.broadcast.check(input);
    assert.equal(reply.outcome,'released');
    assert.deepEqual(await restarted.broadcast.check(input),reply);
  }
  const released = await restarted.broadcast.status({id:open.id,actor:localUser});
  assert.equal(released.verdict,'released');
  const late = released.rows.find(row=>row.agentId===worker.agentId);
  assert.equal(late.source,'entrant');
  assert.equal(late.received,null);
  assert.equal(late.parked,null);
  assert.ok(late.released);
});

test('shutdown requires resumable handoff, and oversized or stale evidence cannot promote it', async t => {
  let revision = 1, stage = 'park';
  const service = await setup(t, {verify:async request=>{
    if (request.call==='authorize') return authorizer(request);
    if (request.call==='coverage') return coverage(request,service.now());
    if (stage==='park') return observed(request,service.now(),{revision,resources:false,handoff:false,fence:'entry',missing:'child still running'});
    if (stage==='unsaved') return observed(request,service.now(),{revision,handoff:false});
    const refs = stage==='oversized' ? Array(4).fill('"'.repeat(256)) : ['fixture:tasks-park','fixture:hq-fence'];
    return observed(request,service.now(),{revision,refs});
  }});
  const {conn,sender,recipient,worker,advance}=service, open=proposal('save-for-shutdown');
  assert.equal((await conn.request('broadcast.open',open)).ok,true);
  const actors=[sender,recipient,worker];
  for (const actor of actors) {
    await acceptRow(conn,open.id,actor);
    assert.equal((await checkRow(conn,open.id,actor)).outcome,'parked');
  }
  const parked = await statusOf(conn,open.id);
  assert.equal(parked.verdict,'incomplete');
  assert.ok(parked.rows.every(row=>row.parked && !row.quiescent));
  stage='unsaved'; revision++;
  for (const actor of actors) assert.equal((await checkRow(conn,open.id,actor)).outcome,'parked');
  assert.equal((await statusOf(conn,open.id)).verdict,'incomplete');
  stage='oversized'; revision++;
  assert.equal((await checkRow(conn,open.id,worker)).outcome,'unknown');
  assert.equal((await statusOf(conn,open.id)).verdict,'incomplete');
  stage='saved'; revision++;
  for (const actor of actors) assert.equal((await checkRow(conn,open.id,actor)).outcome,'quiescent');
  assert.equal((await statusOf(conn,open.id)).verdict,'ready-for-shutdown');
  stage='oversized'; revision++;
  assert.equal((await checkRow(conn,open.id,worker)).outcome,'unknown');
  assert.equal((await statusOf(conn,open.id)).verdict,'incomplete');
  revision -= 2; stage='saved';
  assert.equal((await checkRow(conn,open.id,worker)).outcome,'stale');
  assert.equal((await statusOf(conn,open.id)).verdict,'incomplete');
  advance(31_000);
  assert.equal((await statusOf(conn,open.id)).verdict,'incomplete');
});

test('external writers and unregistered entrants prevent complete coverage', async t => {
  const service = await setup(t,{verify:async request=>request.call==='authorize'?authorizer(request)
    : request.call==='coverage'?coverage(request,NOW):observed(request,NOW)});
  const {conn,agents,sender,recipient,worker}=service;
  delete agents[worker.agentId];
  const gaps = proposal('shared-subsystem');
  gaps.proposal.externalGaps=['another host'];
  const all = proposal('shared-subsystem');
  for (const open of [gaps,all]) {
    assert.equal((await conn.request('broadcast.open',open)).ok,true);
    for (const actor of [sender,recipient]) {
      await acceptRow(conn,open.id,actor);
      assert.equal((await checkRow(conn,open.id,actor)).outcome,'quiescent');
    }
  }
  assert.equal((await statusOf(conn,gaps.id)).verdict,'incomplete');
  assert.equal((await statusOf(conn,all.id)).verdict,'all-held');
  agents[worker.agentId]=addressedRegistry(worker)[worker.agentId];
  const pending=await statusOf(conn,all.id);
  assert.equal(pending.verdict,'incomplete');
  assert.deepEqual(pending.lateJoiners,[worker]);
  const entered=await conn.request('broadcast.enter',{id:all.id,actor:worker,revision:1,scope:'records'});
  assert.equal(entered.membershipRevision,2);
  const registered=await statusOf(conn,all.id);
  assert.equal(registered.verdict,'incomplete');
  assert.deepEqual(registered.lateJoiners,[]);
  assert.equal(registered.rows.find(row=>row.agentId===worker.agentId).source,'entrant');
});

test('a real hung strong verifier times out while ordinary questions remain responsive', {timeout:5000}, async t => {
  const {writeFile}=await import('node:fs/promises');
  const {holdVerifier}=await import('../../../src/serve/quiet-host/verifier.js');
  const p=await tempState(t), file=join(p.stateDir,'verifier');
  await writeFile(file,'#!/bin/sh\nexec /bin/sleep 20\n',{mode:0o700});
  const real=holdVerifier(file,{PATH:'/usr/bin:/bin',HOME:p.stateDir,USER:'fixture'});
  const started=Promise.withResolvers();
  const {conn,inbox,worker}=await setup(t,{verify:async request=>{
    if (request.call==='authorize') return authorizer(request);
    started.resolve();
    return real(request);
  }});
  const open=proposal('shared-subsystem');
  assert.equal((await conn.request('broadcast.open',open)).ok,true);
  const pending=inbox.broadcast.check({id:open.id,actor:worker,revision:1,operationId:randomUUID(),recipient:null});
  await started.promise;
  const q=addressedQuestion({createdAt:NOW,body:{expiresAt:NOW+60_000}}).q;
  const human={...q,to:{kind:'user'}};
  assert.equal((await conn.request('ask',{message:human,handback:false,waiter:null})).ok,true);
  assert.equal((await pending).outcome,'unknown');
});

test('a strong discharge reports an independently applicable quiet hold until it expires', async t => {
  const service = await setup(t,{verify:async request=>{
    if (request.purpose==='quiet-host') return request.call==='authorize'?{authorized:true}:null;
    if (request.call==='authorize') return authorizer(request);
    if (request.call==='coverage') return coverage(request,service.now());
    return observed(request,service.now(),{park:null,resources:false,handoff:false,fence:null,discharged:true});
  }});
  const {conn,inbox,sender,recipient,worker,advance}=service;
  const quiet=await inbox.quietHost.open({id:randomUUID(),actor:localUser,deadline:NOW+95,expiresAt:NOW+100,exemption:null});
  const open=proposal('shared-subsystem');
  assert.equal((await conn.request('broadcast.open',open)).ok,true);
  assert.equal((await conn.request('broadcast.close',{id:open.id,actor:localUser,revision:1,operationId:randomUUID()})).ok,true);
  for (const member of [sender,recipient,worker]) assert.equal((await checkRow(conn,open.id,localUser,2,member)).outcome,'released');
  const overlapping=await statusOf(conn,open.id);
  assert.equal(overlapping.verdict,'released');
  assert.ok(overlapping.rows.every(row=>row.remainingHoldId===quiet.id));
  advance(101);
  assert.ok((await statusOf(conn,open.id)).rows.every(row=>row.remainingHoldId===null));
});

test('issuance retains an exact handle while its liveness is temporarily unknown', async t => {
  const uncertain = new Set([9876]);
  const {conn,worker} = await setup(t,{uncertain});
  const open = proposal('shared-subsystem');
  assert.equal((await conn.request('broadcast.open',open)).ok,true);
  const issued = await statusOf(conn,open.id);
  assert.deepEqual(issued.rows.find(row=>row.agentId===worker.agentId).process,worker.process);
  uncertain.clear();
  assert.equal((await conn.request('broadcast.read',{id:open.id,actor:worker})).ok,true);
  await acceptRow(conn,open.id,worker);
});

test('an older positive cannot restore current evidence after a newer failed check', {timeout:5000}, async t => {
  let planned, nextFailure = false;
  const service = await setup(t,{verify:async request=>{
    if (request.call==='authorize') return authorizer(request);
    if (request.call==='coverage') return coverage(request,service.now());
    if (planned) {
      const previous = planned;
      planned = null;
      previous.started.resolve(request);
      return previous.reply.promise;
    }
    if (nextFailure) return null;
    return observed(request,service.now());
  }});
  const {conn,inbox,sender,recipient,worker,advance}=service;
  const open=proposal('shared-subsystem');
  await conn.request('broadcast.open',open);
  for (const actor of [sender,recipient,worker]) {
    await acceptRow(conn,open.id,actor);
    await checkRow(conn,open.id,actor);
  }
  assert.equal((await statusOf(conn,open.id)).verdict,'all-held');
  const lagged={started:Promise.withResolvers(),reply:Promise.withResolvers()};
  planned=lagged;
  advance(10);
  const sampled=service.now();
  const pending=inbox.broadcast.check({id:open.id,actor:worker,revision:1,operationId:randomUUID(),recipient:null});
  const frame=await lagged.started.promise;
  try {
    advance(10);
    nextFailure=true;
    assert.equal((await checkRow(conn,open.id,worker)).outcome,'unknown');
  } finally {
    lagged.reply.resolve(observed(frame,sampled,{revision:2}));
  }
  assert.equal((await pending).outcome,'stale');
  assert.equal((await statusOf(conn,open.id)).verdict,'incomplete');
});

test('a delayed scope result cannot hide an arrival or supersede a later incomplete check', {timeout:6000}, async t => {
  let heldCoverage, incomplete = false;
  const service = await setup(t,{verify:async request=>{
    if (request.call==='authorize') return authorizer(request);
    if (request.call==='observe') return observed(request,service.now());
    if (heldCoverage) {
      const current=heldCoverage;
      heldCoverage=null;
      current.started.resolve(request);
      return current.reply.promise;
    }
    return incomplete ? {request,coverage:{revision:3,observedAt:service.now(),complete:false,refs:[],gaps:['new guard gap']}}
      : coverage(request,service.now());
  }});
  const {conn,inbox,agents,worker,sender,recipient}=service;
  delete agents[worker.agentId];
  const open=proposal('shared-subsystem');
  await conn.request('broadcast.open',open);
  for (const actor of [sender,recipient]) {
    await acceptRow(conn,open.id,actor);
    await checkRow(conn,open.id,actor);
  }
  assert.equal((await statusOf(conn,open.id)).verdict,'all-held');
  for (const interruption of ['arrival','later-incomplete']) {
    const delayed={started:Promise.withResolvers(),reply:Promise.withResolvers()};
    heldCoverage=delayed;
    const pending=inbox.broadcast.status({id:open.id,actor:localUser});
    const request=await delayed.started.promise;
    try {
      if (interruption==='arrival') agents[worker.agentId]=addressedRegistry(worker)[worker.agentId];
      else {
        incomplete=true;
        assert.equal((await statusOf(conn,open.id)).verdict,'incomplete');
      }
    } finally {
      delayed.reply.resolve(coverage(request,service.now(),2));
    }
    const result=await pending;
    assert.equal(result.verdict,'incomplete');
    if (interruption==='arrival') assert.deepEqual(result.lateJoiners,[worker]);
    delete agents[worker.agentId];
  }
});

test('contradictory discharge leaves the row outstanding and the inbox responsive', async t => {
  const {conn,worker}=await setup(t,{verify:async request=>request.call==='authorize'?authorizer(request)
    : observed(request,NOW,{discharged:true,fence:null,missing:'guard is still present'})});
  const open=proposal('shared-subsystem');
  await conn.request('broadcast.open',open);
  await conn.request('broadcast.close',{id:open.id,actor:localUser,revision:1,operationId:randomUUID()});
  const reply=await checkRow(conn,open.id,localUser,2,worker);
  assert.equal(reply.ok,true,JSON.stringify(reply.error));
  assert.equal(reply.outcome,'unknown');
  assert.equal((await statusOf(conn,open.id)).rows.find(row=>row.agentId===worker.agentId).released,null);
  assert.equal((await conn.request('notify',{message:noticeMessage()})).ok,true);
});

test('a higher HQ scope revision survives reverse request start order', {timeout:6000}, async t => {
  let delayed, revision = 1, unverified = false;
  const service = await setup(t,{verify:async request=>{
    if (request.call==='authorize') return authorizer(request);
    if (request.call==='observe') return observed(request,service.now());
    if (delayed) {
      const waiting = delayed;
      delayed = null;
      waiting.started.resolve(request);
      return waiting.reply.promise;
    }
    return unverified ? null : coverage(request,service.now(),revision);
  }});
  const {conn,inbox,sender,recipient,worker,advance}=service;
  const open=proposal('shared-subsystem');
  assert.equal((await conn.request('broadcast.open',open)).ok,true);
  for (const actor of [sender,recipient,worker]) {
    await acceptRow(conn,open.id,actor);
    await checkRow(conn,open.id,actor);
  }
  assert.equal((await statusOf(conn,open.id)).verdict,'all-held');

  const a={started:Promise.withResolvers(),reply:Promise.withResolvers()};
  delayed=a;
  const earlier=inbox.broadcast.status({id:open.id,actor:localUser});
  const request=await a.started.promise;
  try {
    revision=2;
    assert.equal((await statusOf(conn,open.id)).verdict,'all-held');
  } finally {
    a.reply.resolve({request,coverage:{revision:3,observedAt:service.now(),complete:false,refs:[],gaps:['admission gap']}});
  }
  assert.equal((await earlier).verdict,'incomplete');
  assert.equal((await statusOf(conn,open.id)).verdict,'incomplete');
  revision=4;
  assert.equal((await statusOf(conn,open.id)).verdict,'all-held');

  const old={started:Promise.withResolvers(),reply:Promise.withResolvers()};
  delayed=old;
  const sampled=service.now();
  const pending=inbox.broadcast.status({id:open.id,actor:localUser});
  const oldRequest=await old.started.promise;
  try {
    advance(1);
    unverified=true;
    assert.equal((await statusOf(conn,open.id)).verdict,'incomplete');
  } finally {
    old.reply.resolve(coverage(oldRequest,sampled,5));
  }
  assert.equal((await pending).verdict,'incomplete');
  unverified=false;
  revision=6;
  assert.equal((await statusOf(conn,open.id)).verdict,'all-held');
});

test('strong issuance refuses an unreadable registry or a session without a verifiable binding', async t => {
  const unreadable = await setup(t, { registry: async () => { throw new Error('registry unavailable'); } });
  assert.equal((await unreadable.conn.request('broadcast.open', proposal('information'))).ok, true);
  for (const purpose of ['shared-subsystem', 'save-for-shutdown']) {
    assert.equal((await unreadable.conn.request('broadcast.open', proposal(purpose))).error.code, 'HOLD_CAPACITY');
  }
  const service = await setup(t);
  service.agents['codex:ghost'] = { ...addressedRegistry({ agentId: 'codex:ghost', process: OTHER_HANDLE })['codex:ghost'], process: null };
  const ghost = proposal('shared-subsystem');
  const refused = await service.conn.request('broadcast.open', ghost);
  assert.equal(refused.error.code, 'HOLD_CAPACITY', JSON.stringify(refused));
  assert.equal((await statusOf(service.conn, ghost.id)).error.code, 'NOT_FOUND');
  delete service.agents['codex:ghost'];
  assert.equal((await service.conn.request('broadcast.open', ghost)).ok, true);
});

test('an entrant refused at capacity leaves a gap while held, and release still settles the hold', async t => {
  const extra = Array.from({ length: 14 }, (_, i) => ({ agentId: `codex:extra-${i}`, process: { ...HANDLE, pid: 20_000 + i } }));
  let version = 1;
  const service = await setup(t, { extra, verify: async request => request.call === 'authorize' ? authorizer(request)
    : request.call === 'coverage' ? coverage(request, service.now()) : observed(request, service.now(),
      request.permitted === 'discharge' ? { revision: version++, park: null, resources: false, handoff: false, fence: null, discharged: true }
        : { revision: version++ }) });
  const { conn, agents, inbox } = service, late = extra.at(-1);
  Object.assign(agents, addressedRegistry(...extra));
  delete agents[late.agentId];
  const open = proposal('shared-subsystem');
  assert.equal((await conn.request('broadcast.open', open)).ok, true);
  const opened = await statusOf(conn, open.id);
  assert.equal(opened.rows.length, 16);
  agents[late.agentId] = addressedRegistry(late)[late.agentId];
  const entered = await conn.request('broadcast.enter', { id: open.id, actor: late, revision: 1, scope: 'records' });
  assert.equal(entered.error.code, 'HOLD_CAPACITY');
  const held = await statusOf(conn, open.id);
  assert.equal(held.overflow, true);
  assert.equal(held.verdict, 'incomplete');
  assert.equal((await conn.request('broadcast.close', { id: open.id, actor: localUser, revision: 1, operationId: randomUUID() })).ok, true);
  for (const row of opened.rows) {
    const reply = await inbox.broadcast.check({ id: open.id, actor: localUser, recipient: { agentId: row.agentId, process: row.process }, revision: 2, operationId: randomUUID() });
    assert.equal(reply.outcome, 'released', JSON.stringify(reply));
  }
  const released = await statusOf(conn, open.id);
  assert.equal(released.overflow, true, 'the gap stays on the record');
  assert.equal(released.verdict, 'released', 'settled by the same rule that stops quiet-host blocking');
});
