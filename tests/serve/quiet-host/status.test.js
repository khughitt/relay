import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tempState } from '../../fixtures/relay-state.js';
import { addressedRegistry, HANDLE, OTHER_HANDLE, NOW } from '../../fixtures/interaction.js';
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
  let agents = addressedRegistry(member), registryReads = 0, revision = 1, answer = observation;
  const { inbox } = await openInbox({ stateDir, clock: () => NOW, expectAnswers: () => ({}),
    processOps: { probe: (handle) => ({ status: dead.has(handle.pid) ? 'dead' : 'alive' }) },
    quietHost: { host: HANDLE.host, readRegistry: async () => {
      registryReads++;
      return { schema: 2, generation: 'fixture', revision: revision++, agents };
    }, verify: async (request) => {
      calls.push(request.call);
      if (request.call === 'authorize') return { authorized: true };
      if (request.call === 'coverage') return { coverage: [route] };
      return { observation: answer };
    } } });
  return { api: inbox.quietHost, calls, dead, reads: () => registryReads, setAgents: (...members) => { agents = addressedRegistry(...members); },
    evidence: (next) => { answer = { ...answer, ...next }; } };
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
