import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { tempState } from '../../fixtures/relay-state.js';
import { HANDLE, NOW, addressedRegistry } from '../../fixtures/interaction.js';
import { openInbox } from '../../../src/serve/inbox.js';
import { LAUNCH_LIMITS } from '../../../src/interaction/launch.js';

const user = { kind: 'local-user' };
const member = { agentId: 'claude-code:test', process: HANDLE };
const LAUNCHER = Object.freeze({ ...HANDLE, pid: 5000, start: '200' });

// A fake process table keyed on the full handle, so a reused PID with a new start time is a different process.
async function setup(t) {
  const { stateDir } = await tempState(t);
  let now = NOW, revision = 0;
  const dead = [], hooks = [];
  const processOps = { probe: (handle) => {
    for (const hook of hooks) { const status = hook(handle); if (status) return { status }; }
    return { status: dead.some((d) => isDeepStrictEqual(d, handle)) ? 'dead' : 'alive' };
  } };
  const readRegistry = async () => ({ schema: 2, generation: 'fixture', revision: ++revision, agents: addressedRegistry(member) });
  const verify = async ({ call }) => call === 'authorize' ? { authorized: true } : null;
  const open = async () => (await openInbox({ stateDir, clock: () => now, expectAnswers: () => ({}), processOps,
    quietHost: { host: HANDLE.host, readRegistry, verify } })).inbox;
  const inbox = await open();
  const hold = (patch = {}) => {
    const p = { id: randomUUID(), actor: user, deadline: now + 25, expiresAt: now + 100, exemption: null, ...patch };
    return inbox.quietHost.open(p).then(() => p);
  };
  const close = (id) => inbox.quietHost.close({ actor: user, id, operationId: randomUUID() });
  return { inbox, open, dead, hooks, hold, close, advance: (ms) => { now += ms; } };
}
const launch = (patch = {}) => ({ id: randomUUID(), launcher: LAUNCHER, label: 'band attempt worker 1', ...patch });

test('proof 1: an active hold withholds enter and writes nothing', async (t) => {
  const { inbox, hold } = await setup(t);
  const h = await hold();
  const seq = inbox.seq();
  assert.deepEqual(await inbox.quietHost.enter(launch()), { outcome: 'held', holds: [{ id: h.id, expiresAt: h.expiresAt }] });
  assert.equal(inbox.seq(), seq);
});

test('proof 4: held lists every active hold, earliest expiry first, until the last closes', async (t) => {
  const { inbox, hold, close } = await setup(t);
  const later = await hold({ expiresAt: NOW + 200 }), earlier = await hold({ expiresAt: NOW + 100 });
  const l = launch();
  assert.deepEqual((await inbox.quietHost.enter(l)).holds.map((h) => h.id), [earlier.id, later.id]);
  await close(earlier.id);
  assert.deepEqual(await inbox.quietHost.enter(l), { outcome: 'held', holds: [{ id: later.id, expiresAt: later.expiresAt }] });
  await close(later.id);
  assert.deepEqual(await inbox.quietHost.enter(l), { outcome: 'admitted', id: l.id });
});

test('an expired but unclosed hold no longer withholds enter', async (t) => {
  const { inbox, hold, advance } = await setup(t);
  await hold();
  advance(100);
  assert.equal((await inbox.quietHost.enter(launch())).outcome, 'admitted');
});

test('proof 5: a hold exempting a live member still withholds a launch', async (t) => {
  const { inbox, hold } = await setup(t);
  await hold({ exemption: { member, reason: 'fixture exempt run', releaser: true } });
  assert.equal((await inbox.quietHost.enter(launch())).outcome, 'held');
});

test('proof 9: capacity, replay, conflicts, binding and leave', async (t) => {
  const { inbox, dead } = await setup(t);
  const q = inbox.quietHost;
  const admitted = [];
  for (let i = 0; i < LAUNCH_LIMITS.open; i++) {
    const l = launch({ label: `worker ${i}` });
    assert.deepEqual(await q.enter(l), { outcome: 'admitted', id: l.id });
    admitted.push(l);
  }
  await assert.rejects(q.enter(launch()), { code: 'CAPACITY' });
  const first = admitted[0];
  assert.deepEqual(await q.enter(first), { outcome: 'admitted', id: first.id });
  await assert.rejects(q.enter({ ...first, launcher: { ...LAUNCHER, pid: 5001 } }), { code: 'ID_CONFLICT' });
  await assert.rejects(q.enter({ ...first, label: 'other' }), { code: 'ID_CONFLICT' });
  const left = await q.leave({ id: first.id });
  assert.deepEqual(left, { id: first.id, state: 'ended', end: 'left' });
  assert.deepEqual(await q.leave({ id: first.id }), left);
  assert.deepEqual(await q.enter(first), { outcome: 'ended', id: first.id, end: 'left' });
  await assert.rejects(q.enter({ ...first, label: 'other' }), { code: 'ID_CONFLICT' });
  const next = launch();
  assert.deepEqual(await q.enter(next), { outcome: 'admitted', id: next.id });
  await assert.rejects(q.leave({ id: randomUUID() }), { code: 'NOT_FOUND' });
  await assert.rejects(q.leave({ id: 'nope' }), { code: 'INVALID_INPUT' });
  const gone = { ...LAUNCHER, pid: 6000 };
  dead.push(gone);
  await assert.rejects(q.enter(launch({ launcher: gone })), { code: 'BINDING_UNCONFIRMED' });
  await assert.rejects(q.enter({ ...launch(), extra: 1 }), { code: 'INVALID_INPUT' });
});

test('an id used by another entry kind conflicts', async (t) => {
  const { inbox, hold } = await setup(t);
  const h = await hold();
  await assert.rejects(inbox.quietHost.enter(launch({ id: h.id })), { code: 'ID_CONFLICT' });
  await assert.rejects(inbox.quietHost.leave({ id: h.id }), { code: 'NOT_FOUND' });
});

test('review focus 3: a dead launcher ends its launch, and a reused PID is a different launcher', async (t) => {
  const { inbox, dead } = await setup(t);
  const l = launch();
  await inbox.quietHost.enter(l);
  dead.push(LAUNCHER);
  await inbox.quietHost.refresh();
  const ended = inbox.retained().find((e) => e.id === l.id);
  assert.deepEqual([ended.state, ended.end, ended.live], ['ended', 'launcher gone', 'gone']);
  assert.deepEqual(await inbox.quietHost.leave({ id: l.id }), { id: l.id, state: 'ended', end: 'launcher gone' });
  const reused = launch({ launcher: { ...LAUNCHER, start: '999' } });
  assert.deepEqual(await inbox.quietHost.enter(reused), { outcome: 'admitted', id: reused.id });
});

test('unknown launcher liveness keeps the launch open and marks it', async (t) => {
  const { inbox, hooks } = await setup(t);
  const l = launch();
  await inbox.quietHost.enter(l);
  hooks.push((handle) => isDeepStrictEqual(handle, LAUNCHER) ? 'unknown' : null);
  await inbox.quietHost.refresh();
  const entry = inbox.retained().find((e) => e.id === l.id);
  assert.deepEqual([entry.state, entry.live], ['open', 'unknown']);
  hooks.length = 0;
  await inbox.quietHost.refresh();
  assert.equal(inbox.retained().find((e) => e.id === l.id).live, 'alive');
});

test('staleness: a leave that commits while refresh probes wins over the probe', async (t) => {
  const { inbox, hooks } = await setup(t);
  const l = launch();
  await inbox.quietHost.enter(l);
  let leaving = null;
  hooks.push((handle) => {
    if (!isDeepStrictEqual(handle, LAUNCHER)) return null;
    leaving ??= inbox.quietHost.leave({ id: l.id });
    return 'dead';
  });
  await inbox.quietHost.refresh();
  assert.deepEqual(await leaving, { id: l.id, state: 'ended', end: 'left' });
  assert.equal(inbox.retained().find((e) => e.id === l.id).end, 'left');
  assert.deepEqual(await inbox.quietHost.leave({ id: l.id }), { id: l.id, state: 'ended', end: 'left' });
});

test('enter reclaims capacity from launches whose launcher died', async (t) => {
  const { inbox, dead } = await setup(t);
  const launchers = Array.from({ length: LAUNCH_LIMITS.open }, (_, i) => ({ ...LAUNCHER, pid: 7000 + i }));
  for (const launcher of launchers) await inbox.quietHost.enter(launch({ launcher }));
  dead.push(launchers[3]);
  assert.equal((await inbox.quietHost.enter(launch())).outcome, 'admitted');
});

test('open launches survive a restart, and a hold opened later still withholds new launches', async (t) => {
  const { inbox, open } = await setup(t);
  const l = launch();
  await inbox.quietHost.enter(l);
  const reopened = await open();
  assert.deepEqual(await reopened.quietHost.enter(l), { outcome: 'admitted', id: l.id });
  await reopened.quietHost.open({ id: randomUUID(), actor: user, deadline: NOW + 25, expiresAt: NOW + 100, exemption: null });
  assert.equal((await reopened.quietHost.enter(launch())).outcome, 'held');
});

test('live inbox watchers never receive a launch committed while they listen', async (t) => {
  const { inbox } = await setup(t);
  const events = [];
  await inbox.watch(0, (event) => events.push(event));
  const stop = inbox.subscribe((event) => events.push(event));
  t.after(stop);
  const l = launch();
  await inbox.quietHost.enter(l);
  await inbox.quietHost.leave({ id: l.id });
  await inbox.idle();
  assert.deepEqual(events, []);
});
