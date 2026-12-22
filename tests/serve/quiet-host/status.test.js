import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tempState } from '../../fixtures/relay-state.js';
import { addressedRegistry, HANDLE, OTHER_HANDLE, NOW } from '../../fixtures/interaction.js';
import { loadStore } from '../../../src/interaction/store.js';
import { closeBroadcast } from '../../../src/interaction/broadcast.js';
import { broadcast, writerRow } from '../../fixtures/writer-hold/entry.js';
import { openInbox } from '../../../src/serve/inbox.js';

const actor = { kind: 'local-user' };
const member = { agentId: 'claude-code:root', process: HANDLE };
const late = { agentId: 'codex:late', process: OTHER_HANDLE };
const route = { harness: 'claude-code', version: 'fixture', mode: 'manual', configuration: 'fixture', covered: true, gaps: [] };
const observation = { revision: 1, configuration: 'fixture', refs: ['test'], fenced: true, load: 'drained',
  stopped: false, ended: false, discharged: false, continued: null, withheld: null, missing: null, root: null };

async function setup(t) {
  const { stateDir } = await tempState(t);
  const dead = new Set(), calls = [];
  let agents = addressedRegistry(member), registryReads = 0, revision = 1, answer = observation, now = NOW, observe, routes = [route];
  const { inbox } = await openInbox({ stateDir, clock: () => now, expectAnswers: () => ({}),
    processOps: { probe: (handle) => ({ status: dead.has(handle.pid) ? 'dead' : 'alive' }) },
    quietHost: { host: HANDLE.host, readRegistry: async () => {
      registryReads++;
      return { schema: 2, generation: 'fixture', revision: revision++, agents };
    }, verify: async (request) => {
      calls.push(request.call);
      if (request.call === 'authorize') return { authorized: true };
      if (request.call === 'coverage') return { coverage: routes };
      return { observation: observe ? await observe(request) : answer };
    } } });
  return { api: inbox.quietHost, calls, dead, reads: () => registryReads, setAgents: (...members) => { agents = addressedRegistry(...members); },
    evidence: (next) => { answer = { ...answer, ...next }; },
    setRoutes: (qualified) => { routes = qualified; },
    setRegistry: (rows) => { agents = rows; },
    setObserve: (fn) => { observe = fn; },
    advance: (ms) => { now += ms; } };
}
const proposal = () => ({ actor, id: randomUUID(), deadline: NOW + 50, expiresAt: NOW + 100, exemption: null });

test('lookup is cheap when idle and admits a late exact registry binding before replying', async (t) => {
  const { api, reads, calls, setAgents } = await setup(t);
  assert.deepEqual(await api.lookup(late.agentId), { obligations: [] });
  assert.deepEqual([reads(), calls.length], [0, 0]);
  const p = proposal();
  await api.open(p);
  setAgents(member, late);
  assert.deepEqual(await api.lookup(late.agentId), { obligations: [{ id: p.id, expiresAt: p.expiresAt }] });
  const state = await api.status({ id: p.id, actor });
  assert.deepEqual(state.rows.map((row) => [row.agentId, row.source]), [[member.agentId, 'issuance'], [late.agentId, 'entrant']]);
  assert.equal(state.rows[1].state, 'unverifiable');
  await assert.rejects(api.status({ id: p.id, actor: { ...late, process: HANDLE } }), { code: 'FORBIDDEN' });
});

test('verified status reports busy, drained, unknown coverage and confirmed death distinctly', async (t) => {
  const { api, evidence, dead, setAgents } = await setup(t);
  const p = proposal();
  await api.open(p);
  evidence({ load: 'busy' });
  assert.equal((await api.status({ id: p.id, actor, verified: true })).verdict, 'not quiet');
  evidence({ revision: 2, load: 'drained' });
  assert.equal((await api.status({ id: p.id, actor, verified: true })).verdict, 'all quiet');
  setAgents(late);
  dead.add(HANDLE.pid);
  const status = await api.status({ id: p.id, actor });
  assert.equal(status.verdict, 'quiet except unverifiable');
  assert.deepEqual(status.rows.map((r) => r.state), ['gone', 'unverifiable']);
  assert.equal(status.coverage[0].mode, 'manual');
});

test('a quiet watch performs registry reconciliation without periodic verifier calls', async (t) => {
  const { api, calls, reads } = await setup(t);
  const p = proposal();
  await api.open(p);
  await api.status({ id: p.id, actor, verified: true });
  const states = [];
  const watch = await api.watch({ id: p.id, actor }, (state) => states.push(state), assert.fail);
  try {
    const before = [calls.length, reads()];
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal(states[0].verdict, 'all quiet');
    assert.equal(calls.length, before[0]);
    assert.ok(reads() > before[1]);
  } finally { watch.unsubscribe(); }
});

test('a missing candidate during an active lookup cannot hide a hold opened while it probes', async (t) => {
  const { stateDir } = await tempState(t);
  const hit = Promise.withResolvers(), release = Promise.withResolvers();
  let stall = false;
  const { inbox } = await openInbox({ stateDir, clock: () => NOW, expectAnswers: () => ({}),
    processOps: { probe: () => ({ status: 'alive' }) },
    quietHost: { host: HANDLE.host, readRegistry: async () => {
      if (stall) { stall = false; hit.resolve(); await release.promise; }
      return { schema: 2, generation: 'fixture', revision: 1, agents: addressedRegistry(member) };
    }, verify: async ({ call }) => call === 'authorize' ? { authorized: true } : { coverage: [route] } } });
  const one = proposal(), two = proposal();
  await inbox.quietHost.open(one);
  stall = true;
  const reading = inbox.quietHost.lookup(member.agentId);
  await hit.promise;
  await inbox.quietHost.open(two);
  release.resolve();
  const { obligations } = await reading;
  assert.deepEqual(obligations.map(({ id }) => id), [one.id, two.id]);
});

test('a registry snapshot older than one already reconciled is not applied', async (t) => {
  const { stateDir } = await tempState(t);
  const hit = Promise.withResolvers(), release = Promise.withResolvers();
  let agents = addressedRegistry(member), stall = false;
  const { inbox } = await openInbox({ stateDir, clock: () => NOW, expectAnswers: () => ({}),
    processOps: { probe: () => ({ status: 'alive' }) },
    quietHost: { host: HANDLE.host, readRegistry: async () => {
      const seen = agents;
      if (stall) { stall = false; hit.resolve(); await release.promise; }
      return { schema: 2, generation: 'fixture', revision: 1, agents: seen };
    }, verify: async ({ call }) => call === 'authorize' ? { authorized: true } : { coverage: [route] } } });
  const p = proposal();
  await inbox.quietHost.open(p);
  agents = addressedRegistry(member, late);
  stall = true;
  const older = inbox.quietHost.status({ id: p.id, actor });
  await hit.promise;
  agents = addressedRegistry(member);
  const seq = inbox.seq();
  await inbox.quietHost.status({ id: p.id, actor });
  assert.equal(inbox.seq(), seq, 'the newer snapshot changed nothing');
  release.resolve();
  assert.deepEqual((await older).rows.map((row) => row.agentId), [member.agentId], 'the older snapshot named a member the newer one no longer had');
  assert.equal(inbox.seq(), seq);
});

for (const newestFirst of [false, true]) test(`independent replies commit by evidence revision (newest first: ${newestFirst})`, async (t) => {
  const { api, setObserve } = await setup(t);
  const p = proposal();
  await api.open(p);
  const started = Promise.withResolvers();
  const evidence = [Promise.withResolvers(), Promise.withResolvers()];
  let called = 0;
  setObserve(() => {
    const next = evidence[called++];
    if (called === 2) started.resolve();
    return next.promise;
  });
  const one = api.memberEvent({ id: p.id, actor: member }, false);
  const two = api.memberEvent({ id: p.id, actor: member }, false);
  await started.promise;
  const older = { ...observation, revision: 1 }, newer = { ...observation, revision: 2, load: 'busy' };
  if (newestFirst) {
    evidence[1].resolve(newer); await two;
    evidence[0].resolve(older); await one;
  } else {
    evidence[0].resolve(older); await one;
    evidence[1].resolve(newer); await two;
  }
  const final = await api.status({ id: p.id, actor });
  assert.equal(final.rows[0].observation.revision, 2);
  assert.equal(final.verdict, 'not quiet');
});

test('a Codex worker sharing its root process is not a duplicate root binding', async (t) => {
  const { api, setRegistry, setObserve } = await setup(t);
  const root = { agentId: 'codex:root', process: HANDLE };
  const worker = { agentId: 'codex:worker', process: HANDLE };
  const rows = addressedRegistry(root, worker);
  Object.assign(rows[worker.agentId], { scope: 'worker', root: root.agentId });
  setRegistry(rows);
  setObserve(({ member }) => ({ ...observation, root: member.agentId === worker.agentId ? root : null }));
  const p = proposal();
  await api.open(p);
  const status = await api.status({ id: p.id, actor, verified: true });
  assert.equal(status.rows[0].live, 'alive');
  assert.equal((await api.lookup(root.agentId)).obligations.length, 1);
});

test('a second root claiming the same process refuses exempt issuance and delegated release', async (t) => {
  const { api, setAgents } = await setup(t);
  const alias = { ...member, agentId: 'claude-code:alias' };
  const exemption = { member, reason: 'fixture run', releaser: true };
  setAgents(member, alias);
  await assert.rejects(api.open({ ...proposal(), exemption }), { code: 'BINDING_UNCONFIRMED' });
  setAgents(member);
  const p = proposal();
  await api.open({ ...p, exemption });
  setAgents(member, alias);
  await assert.rejects(api.close({ id: p.id, actor: member, operationId: randomUUID() }), { code: 'FORBIDDEN' });
  assert.equal((await api.close({ id: p.id, actor, operationId: randomUUID() })).close.reason, 'explicit');
});

test('a live worker loses its exemption when the containing root dies before registry removal', async (t) => {
  const { api, setRegistry, setObserve, setRoutes, dead } = await setup(t);
  const root = { agentId: 'codex:root', process: HANDLE };
  setRoutes([{ ...route, harness: 'codex' }]);
  const child = { agentId: 'codex:worker', process: OTHER_HANDLE };
  // The injected registry expresses a worker with a separately tracked process.
  const rows = addressedRegistry(root, child);
  Object.assign(rows[child.agentId], { scope: 'worker', root: root.agentId });
  setRegistry(rows);
  setObserve(() => ({ ...observation, root }));
  const p = proposal();
  await api.open({ ...p, exemption: { member: root, reason: 'fixture', releaser: false } });
  await api.status({ id: p.id, actor, verified: true });
  assert.deepEqual((await api.lookup(child.agentId)).obligations, []);
  dead.add(HANDLE.pid);
  assert.equal((await api.lookup(child.agentId)).obligations[0]?.id, p.id);
});

test('an absent fence stays not quiet when the load observation is missing', async (t) => {
  const { api, evidence, calls } = await setup(t);
  const p = proposal();
  await api.open(p);
  evidence({ fenced: false, load: null, missing: 'unknown load' });
  const state = await api.status({ id: p.id, actor, verified: true });
  assert.equal(state.rows[0].state, 'unfenced');
  assert.equal(state.verdict, 'not quiet');
  const watch = await api.watch({ id: p.id, actor }, () => {}, assert.fail);
  const before = calls.length;
  try {
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.ok(calls.length > before);
  } finally { watch.unsubscribe(); }
});

test('unread busy and quiet transitions record their commit time', async (t) => {
  const { api, evidence, advance } = await setup(t);
  const p = proposal();
  await api.open(p);
  assert.equal((await api.status({ id: p.id, actor, verified: true })).verdict, 'all quiet');
  advance(5);
  evidence({ revision: 2, load: 'busy' });
  await api.memberEvent({ id: p.id, actor: member }, false);
  advance(5);
  evidence({ revision: 3, load: 'drained' });
  await api.memberEvent({ id: p.id, actor: member }, false);
  advance(5);
  const status = await api.status({ id: p.id, actor });
  assert.equal(status.verdict, 'all quiet');
  assert.equal(status.verdictSince, NOW + 10);
});

test('a worker contained by an obligated root is still withheld by an overlapping hold', async (t) => {
  const { api, setRegistry, setObserve, setRoutes } = await setup(t);
  const root = { agentId: 'codex:root', process: HANDLE };
  setRoutes([{ ...route, harness: 'codex' }]);
  const worker = { agentId: 'codex:worker', process: OTHER_HANDLE };
  const rows = addressedRegistry(root, worker);
  Object.assign(rows[worker.agentId], { scope: 'worker', root: root.agentId });
  setRegistry(rows);
  setObserve(({ member: requested }) => ({ ...observation, stopped: true, root: requested.agentId === worker.agentId ? root : null }));
  const one = proposal(), two = proposal();
  await api.open(one);
  await api.open(two);
  await api.status({ id: one.id, actor, verified: true });
  await api.status({ id: two.id, actor, verified: true });
  await api.close({ id: one.id, actor, operationId: randomUUID() });
  const { obligations } = await api.lookup(worker.agentId);
  assert.deepEqual(obligations.map((o) => o.id), [two.id]);
  const release = await api.status({ id: one.id, actor });
  assert.equal(release.rows[1].withheld, two.id);
});

test('quiet release sees a closed strong hold through restart and ignores informational notices', async (t) => {
  const { stateDir } = await tempState(t);
  const { store } = await loadStore(stateDir);
  const options = {stateDir, clock:()=>NOW+120, expectAnswers:()=>({}),
    processOps:{probe:()=>({status:'alive'})}, quietHost:{host:HANDLE.host,
      readRegistry:async()=>({generation:'fixture',revision:1,agents:addressedRegistry(member)}),
      verify:async ({call})=>call==='authorize'?{authorized:true}:call==='coverage'?{coverage:[route]}:{observation:{...observation,stopped:true}}}};
  const strong = broadcast('shared-subsystem', {rows:[writerRow(member)]});
  const closed = closeBroadcast(strong,actor,1,randomUUID(),NOW+110).entry;
  await store.put(closed);
  await store.put(broadcast('information',{rows:[writerRow(member)],deadline:NOW+400}));
  const {inbox} = await openInbox(options);
  const quiet = {...proposal(),deadline:NOW+160,expiresAt:NOW+200};
  await inbox.quietHost.open(quiet);
  await inbox.quietHost.status({id:quiet.id,actor,verified:true});
  await inbox.quietHost.close({id:quiet.id,actor,operationId:randomUUID()});
  const status = await inbox.quietHost.status({id:quiet.id,actor});
  assert.equal(status.rows[0].withheld,strong.id);
});

test('verdict counts open launches: a running launch is busy, unknown launcher liveness caps the verdict', async () => {
  const { verdict, launchStatus } = await import('../../../src/serve/quiet-host/status.js');
  const { makeHold } = await import('../../../src/interaction/hold.js');
  const { makeLaunch, markLaunchLive } = await import('../../../src/interaction/launch.js');
  const hold = { ...makeHold({ id: randomUUID(), openedAt: NOW, deadline: NOW + 50, expiresAt: NOW + 100, exemption: null,
    host: HANDLE.host, snapshot: 'fixture', rows: [{ agentId: member.agentId, process: HANDLE, source: 'issuance', root: null,
      live: 'alive', receivedAt: null, waits: [], waited: false, woke: false, observation, unavailable: false }] }), coverage: [route] };
  const running = makeLaunch({ id: randomUUID(), launcher: OTHER_HANDLE, label: 'worker' }, NOW);
  const unknown = markLaunchLive(running, NOW + 1, 'unknown');
  assert.deepEqual(launchStatus(running), { state: 'busy', reason: 'admitted launch running' });
  assert.deepEqual(launchStatus(unknown), { state: 'unverifiable', reason: 'launcher liveness unknown' });
  assert.equal(verdict(hold, []), 'all quiet');
  assert.equal(verdict(hold, [running]), 'not quiet');
  assert.equal(verdict(hold, [unknown]), 'quiet except unverifiable');
  assert.equal(verdict({ ...hold, coverage: null }, [unknown]), 'unknown');
  assert.equal(verdict({ ...hold, close: { revision: 2, at: NOW + 1, actor, reason: 'explicit', operationId: randomUUID() } }, [running]), 'released');
});
