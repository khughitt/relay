import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { tempState } from '../../fixtures/relay-state.js';
import { HANDLE, NOW, addressedRegistry } from '../../fixtures/interaction.js';
import { openInbox } from '../../../src/serve/inbox.js';
import { LAUNCH_LIMITS } from '../../../src/interaction/launch.js';
import * as fs from 'node:fs/promises';

const user = { kind: 'local-user' };
const member = { agentId: 'claude-code:test', process: HANDLE };
const LAUNCHER = Object.freeze({ ...HANDLE, pid: 5000, start: '200' });

const route = { harness: 'claude-code', version: 'fixture', mode: 'manual', configuration: 'fixture', covered: true, gaps: [] };
const observation = { revision: 1, configuration: 'fixture', refs: ['test'], fenced: true, load: 'drained',
  stopped: false, ended: false, discharged: false, continued: null, withheld: null, missing: null, root: null };

// A fake process table keyed on the full handle, so a reused PID with a new start time is a different process.
// The verifier authorizes (optionally after `gate`), reports full coverage and quiet observations for the member.
async function setup(t, { gate = null } = {}) {
  const { stateDir } = await tempState(t);
  let now = NOW, revision = 0;
  const dead = [], hooks = [], committed = [];
  const processOps = { probe: (handle) => {
    for (const hook of hooks) { const status = hook(handle); if (status) return { status }; }
    return { status: dead.some((d) => isDeepStrictEqual(d, handle)) ? 'dead' : 'alive' };
  } };
  const readRegistry = async () => ({ schema: 2, generation: 'fixture', revision: ++revision, agents: addressedRegistry(member) });
  const verify = async ({ call }) => {
    if (call === 'authorize') { await gate?.promise; return { authorized: true }; }
    return call === 'coverage' ? { coverage: [route] } : { observation };
  };
  const open = async (io) => (await openInbox({ stateDir, clock: () => now, expectAnswers: () => ({}), processOps, ...(io ? { io } : {}),
    onCommit: (entry) => committed.push(entry),
    quietHost: { host: HANDLE.host, readRegistry, verify } })).inbox;
  const inbox = await open();
  const hold = (patch = {}, target = inbox) => {
    const p = { id: randomUUID(), actor: user, deadline: now + 25, expiresAt: now + 100, exemption: null, ...patch };
    return target.quietHost.open(p).then(() => p);
  };
  const close = (id) => inbox.quietHost.close({ actor: user, id, operationId: randomUUID() });
  return { inbox, open, dead, hooks, hold, close, committed, advance: (ms) => { now += ms; } };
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

const holdEntry = (inbox, id) => inbox.retained().find((e) => e.id === id);
const status = (inbox, id, verified = false) => inbox.quietHost.status({ actor: user, id, verified });

test('proof 2: a launch admitted while a hold is being authorized counts in that hold', async (t) => {
  const gate = Promise.withResolvers();
  const { inbox, hold } = await setup(t, { gate });
  const opening = hold();
  const l = launch();
  assert.deepEqual(await inbox.quietHost.enter(l), { outcome: 'admitted', id: l.id });
  gate.resolve();
  const h = await opening;
  const s = await status(inbox, h.id);
  assert.equal(s.verdict, 'not quiet');
  assert.deepEqual(s.launches.map((x) => [x.id, x.label, x.live, x.state, x.reason]),
    [[l.id, l.label, 'alive', 'busy', 'admitted launch running']]);
  assert.equal(holdEntry(inbox, h.id).acquiredAt, null);
});

test('proof 2 reversed: a hold committed first withholds the launch', async (t) => {
  const { inbox, hold } = await setup(t);
  const h = await hold();
  assert.deepEqual((await inbox.quietHost.enter(launch())).holds.map((x) => x.id), [h.id]);
});

for (const how of ['leave', 'launcher death']) {
  test(`proof 3: a hold acquires once its launch ends by ${how}`, async (t) => {
    const { inbox, hold, dead } = await setup(t);
    const l = launch();
    await inbox.quietHost.enter(l);
    const h = await hold();
    assert.equal((await status(inbox, h.id, true)).verdict, 'not quiet');
    assert.equal(holdEntry(inbox, h.id).acquiredAt, null);
    if (how === 'leave') await inbox.quietHost.leave({ id: l.id });
    else dead.push(LAUNCHER);
    const s = await status(inbox, h.id);
    assert.deepEqual([s.verdict, s.launches], ['all quiet', []]);
    assert.equal(holdEntry(inbox, l.id).end, how === 'leave' ? 'left' : 'launcher gone');
    assert.equal(typeof holdEntry(inbox, h.id).acquiredAt, 'number');
  });
}

test('proof 10: a watch sees a launcher flip to unknown, and a closed hold lists no launches', async (t) => {
  const { inbox, hold, hooks, advance, close } = await setup(t);
  await inbox.quietHost.enter(launch());
  const h = await hold();
  await status(inbox, h.id, true);
  const pushes = [];
  const watch = await inbox.quietHost.watch({ actor: user, id: h.id }, (v) => pushes.push(v), () => {});
  t.after(() => watch.unsubscribe());
  const before = pushes.at(-1);
  assert.equal(before.verdict, 'not quiet');
  advance(5);
  hooks.push((handle) => isDeepStrictEqual(handle, LAUNCHER) ? 'unknown' : null);
  await status(inbox, h.id);
  const after = pushes.at(-1);
  assert.equal(after.verdict, 'quiet except unverifiable');
  assert.ok(after.verdictSince > before.verdictSince);
  assert.deepEqual(after.launches.map((x) => [x.live, x.state, x.reason]), [['unknown', 'unverifiable', 'launcher liveness unknown']]);
  hooks.length = 0;
  await close(h.id);
  const late = launch();
  assert.equal((await inbox.quietHost.enter(late)).outcome, 'admitted');
  assert.deepEqual((await status(inbox, h.id)).launches, []);
});

test('review focus 2: a launch change closes an expired hold as expiry and never re-saves it active', async (t) => {
  const { inbox, hold, advance, committed } = await setup(t);
  const l = launch();
  await inbox.quietHost.enter(l);
  const h = await hold();
  const mark = committed.length;
  advance(150);
  await inbox.quietHost.leave({ id: l.id });
  const holds = committed.slice(mark).filter((e) => e.id === h.id);
  assert.equal(holds.length, 1);
  assert.deepEqual([holds[0].state, holds[0].close.reason, holds[0].log.at(-1).cause], ['closed', 'expiry', 'expiry']);
  assert.ok(!holds[0].log.some((row) => row.cause === 'launches' && row.at >= h.expiresAt));
});

test('proof 7: an open launch survives a restart and counts in a hold opened after it', async (t) => {
  const { inbox, open, hold } = await setup(t);
  await inbox.quietHost.enter(launch());
  const reopened = await open();
  const h = await hold({}, reopened);
  assert.equal((await status(reopened, h.id)).verdict, 'not quiet');
});

test('review focus 4: restart and a halted re-save both recover the hold acquisition', async (t) => {
  const { inbox, open, hold, dead } = await setup(t);
  const l = launch();
  await inbox.quietHost.enter(l);
  const h = await hold();
  assert.equal((await status(inbox, h.id, true)).verdict, 'not quiet');
  dead.push(LAUNCHER);
  const restarted = await open();
  assert.equal((await status(restarted, h.id)).verdict, 'all quiet');
  assert.equal(holdEntry(restarted, l.id).end, 'launcher gone');
  assert.equal(typeof holdEntry(restarted, h.id).acquiredAt, 'number');
});

test('review focus 4: a re-save interrupted by a failed write completes at the next start', async (t) => {
  const { inbox, open, hold } = await setup(t);
  const l = launch();
  await inbox.quietHost.enter(l);
  const h = await hold();
  await status(inbox, h.id, true);
  // Armed only after the failing inbox's own startup re-save, so the leave's re-save is the write that fails.
  let armed = false;
  const io = { ...fs, rename: async (from, to) => {
    if (armed && to.endsWith(`${h.id}.json`)) { armed = false; throw Object.assign(new Error('crash'), { code: 'EIO' }); }
    return fs.rename(from, to);
  } };
  const failing = await open(io);
  armed = true;
  await assert.rejects(failing.quietHost.leave({ id: l.id }), { code: 'STORE_FAILED' });
  assert.equal(armed, false);
  const recovered = await open();
  assert.equal(holdEntry(recovered, l.id).end, 'left');
  assert.equal(typeof holdEntry(recovered, h.id).acquiredAt, 'number');
});
