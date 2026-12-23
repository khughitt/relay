import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { root, dir, load, scratch, sub, passingRun, CAPTURE, FAKE_AGY, hasTmux, MAIN_MODEL, fakeElf, timelineOf, candidateRuntime } from '../../../fixtures/qualification-probes.js';

// ---- agy containment, schedule and PreInvocation probes (outer-timeout, outer-kill, schedule, preinvocation) ----

const RELAY_BIN = '/r/bin/relay.js';
const relayHookArgv = (event) => ['/usr/bin/node', RELAY_BIN, 'hook', '--harness', 'agy', '--outer-ms', '60000', '--subscribers', '/run/cfg/subscribers.json', event];
const shimArgv = (event) => ['/usr/bin/node', CAPTURE, '/run', event, '--', ...relayHookArgv(event)];
const failedChecks = (verdict) => verdict.checks.filter((c) => c.status === 'failed').map((c) => c.name);
const exercised = (verdict) => Object.fromEntries(Object.entries(verdict.findings.outerFailure.events).map(([event, entry]) => [event, entry.exercised]));

/**
 * A scratch directory for a fake agy run. Its cleanup, which also runs when the test fails or times out, first
 * ends every process whose command line or environment names the directory (a tmux server, the fake agy, a relay
 * hook or subscriber), then removes it.
 */
const fakeRunDir = (t) => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'relay-probes-')));
  t.after(() => {
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
      let named = false;
      for (const file of ['cmdline', 'environ']) { try { named ||= readFileSync(join('/proc', name, file), 'utf8').includes(path); } catch {} }
      if (named) { try { process.kill(Number(name), 'SIGKILL'); } catch {} }
    }
    rmSync(path, { recursive: true, force: true });
  });
  return path;
};

/**
 * A recorded agy outer-timeout or outer-kill run on disk: a hanging subscriber per event that relay contained, the
 * hooks' relay state at <run>/hook-state (the RELAY_STATE_DIR probe.json records), and <run>/state left empty. `o`
 * changes one part: `kills` replaces the kill records, `child` leaves an outstanding child record in the hooks' state.
 */
async function agyOuterRun(t, mode, o = {}) {
  const { PROBES } = await load('agy.mjs');
  const run = realpathSync(scratch(t)), M = 'abc123', stateDir = join(run, 'hook-state');
  for (const name of ['subs', 'native', 'requests', 'work', 'state/children', 'hook-state/children']) mkdirSync(join(run, name), { recursive: true });
  const write = (path, value) => writeFileSync(join(run, path), typeof value === 'string' ? value : JSON.stringify(value));
  write('probe.json', { schema: 1, harness: 'agy', version: '1.6.1', sessionMode: 'interactive', platform: 'linux', probe: `outer-${mode}`, marker: M,
    relay: { checkout: '/r', bin: RELAY_BIN, commit: 'f'.repeat(40), dirty: false }, stateDir, expect: PROBES[`outer-${mode}`].expect({ marker: M }) });
  const envelope = (kind, nativeEvent) => JSON.stringify({ schema: 2, type: 'event', event: { kind, harness: 'agy', nativeEvent } });
  write('subs/1000-11-hang-session-start-SessionStart.json', envelope('session-start', 'SessionStart'));
  write('subs/5000-12-hang-turn-end-Stop.json', envelope('turn-end', 'Stop'));
  write('lifetimes.json', [{ pid: 11, args: ['hang', '30'], firstSeen: 1000, lastSeen: 2000 }, { pid: 12, args: ['hang', '30'], firstSeen: 5000, lastSeen: 6000 }]);
  write('kills.json', o.kills ?? (mode === 'kill' ? [{ at: 2000, pid: 21, event: 'SessionStart', argv: relayHookArgv('SessionStart') }, { at: 6000, pid: 22, event: 'Stop', argv: relayHookArgv('Stop') }] : []));
  write('requests/model-1.json', { route: 'r', model: MAIN_MODEL, main: true, body: { contents: [{ role: 'user', parts: [{ text: `probe outer ${M}: reply` }] }] } });
  write('timeline.jsonl', `${JSON.stringify({ source: 'model', n: 1, main: true, at: 4000 })}\n`);
  if (o.child) write('hook-state/children/n1.json', { nonce: 'n1', child: { pid: 11 } });
  for (const [name, value] of [['survivors.json', []], ['reap.json', { status: 0, stdout: '', stderr: '' }]]) write(name, value);
  return { run, stateDir };
}

/** The outerFailure cell of agy's SessionStart notice and Stop guard routes, from outer-timeout and outer-kill verdicts. */
async function outerCells(probes) {
  const { contractBlock } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/contract/cells.mjs')).href);
  const block = contractBlock({ harness: 'agy', version: '1.6.1', mode: 'interactive', platform: 'linux', relayCommit: 'f'.repeat(40), at: '2026-12-21', note: 'test',
    routes: [{ event: 'SessionStart', role: 'notice', kind: 'session-start' }, { event: 'Stop', role: 'guard', kind: 'turn-end' }], label: 'test', probes,
    selection: () => ({ finding: { status: 'unknown', evidence: ['no selection'] }, cases: [] }), decode: () => ({ status: 'unknown', evidence: ['no decode'] }), notApplicable: () => null });
  return block.routes.map((route) => route.outerFailure.status);
}

test('the child-record scan reads the hooks\' RELAY_STATE_DIR as the run recorded it, so an outstanding child there is never read as clean', async (t) => {
  // Break caught: reading <run>/state passes clean while the hooks' state holds an outstanding child (Review Focus 3).
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const judged = async (mode, o) => judgeRun(loadRun((await agyOuterRun(t, mode, o)).run));
  const clean = await judged('timeout'), kill = await judged('kill');
  assert.equal(clean.passed, true, JSON.stringify(clean.checks.filter((c) => c.status !== 'passed')));
  assert.deepEqual(clean.findings.outerFailure.unrecorded, []);
  assert.deepEqual(await outerCells({ 'outer-timeout': clean, 'outer-kill': kill }), ['passed', 'passed']);
  const { run } = await agyOuterRun(t, 'timeout', { child: true });
  assert.deepEqual(loadRun(run).children, { n1: 11 }, 'the child record in the recorded state directory, not <run>/state');
  const outstanding = judgeRun(loadRun(run));
  assert.deepEqual(outstanding.findings.outerFailure.unrecorded, ['relay reap']);
  assert.deepEqual(await outerCells({ 'outer-timeout': outstanding, 'outer-kill': kill }), ['unknown', 'unknown']);
  // An agy run that names no state directory has no child-record evidence rather than an empty one.
  const unnamed = (await agyOuterRun(t, 'timeout')).run;
  const meta = JSON.parse(readFileSync(join(unnamed, 'probe.json'), 'utf8'));
  delete meta.stateDir;
  writeFileSync(join(unnamed, 'probe.json'), JSON.stringify(meta));
  assert.equal(loadRun(unnamed).children, null);
  assert.deepEqual(judgeRun(loadRun(unnamed)).findings.outerFailure.unrecorded, ['child records']);
});

test('relay reap and the registry snapshot use the RELAY_STATE_DIR the harness module set, never a fixed <run>/state', async (t) => {
  // Break caught: reap and the registry check reading another directory than the hooks' and passing clean (Review Focus 3).
  const { hookStateDir, reapRelay, snapshotRegistry } = await load('cli.mjs');
  const run = realpathSync(scratch(t)), stateDir = join(run, 'hook-state'), cfgDir = join(run, 'cfg');
  for (const path of [join(run, 'state'), cfgDir, stateDir]) mkdirSync(path, { recursive: true });
  assert.equal(hookStateDir({ env: { RELAY_STATE_DIR: stateDir } }), stateDir);
  assert.throws(() => hookStateDir({ env: {} }), /RELAY_STATE_DIR/);
  assert.throws(() => hookStateDir({ env: { RELAY_STATE_DIR: 'state' } }), /RELAY_STATE_DIR/);
  // A stand-in for relay that records the arguments and environment reap ran with.
  const fakeRelay = join(run, 'fake-relay.mjs'), seen = join(run, 'reap-call.json');
  writeFileSync(fakeRelay, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env }));\nprocess.stderr.write('reaped\\n');\n`);
  reapRelay({ node: process.execPath, relayBin: fakeRelay, root: run, cfgDir, stateDir });
  const call = JSON.parse(readFileSync(seen, 'utf8'));
  assert.equal(call.env.RELAY_STATE_DIR, stateDir);
  assert.deepEqual(Object.keys(call.env).sort(), ['HOME', 'PATH', 'RELAY_STATE_DIR']);
  assert.deepEqual(call.argv.slice(0, 3), ['reap', '--outer-ms', '10000']);
  assert.deepEqual(JSON.parse(readFileSync(join(run, 'reap.json'), 'utf8')), { status: 0, stdout: '', stderr: 'reaped\n' });
  writeFileSync(join(stateDir, 'agents.json'), JSON.stringify({ agents: { 'agy:c1': { id: 'agy:c1' } } }));
  writeFileSync(join(run, 'state', 'agents.json'), JSON.stringify({ agents: {} }));
  snapshotRegistry({ stateDir, root: run, log: () => {} });
  assert.deepEqual(JSON.parse(readFileSync(join(run, 'registry.json'), 'utf8')), { agents: { 'agy:c1': { id: 'agy:c1' } } });
});

test('a kill counts for an event only when it reached the relay hook process, never a capture shim or another process', async (t) => {
  // Break caught: a wrapper-only kill crediting an event's containment (Review Focus 10, plan round 3 C1).
  const { loadRun, judgeRun, programIndex } = await load('verdict.mjs');
  const judged = async (mode, o) => judgeRun(loadRun((await agyOuterRun(t, mode, o)).run));
  const timeout = await judged('timeout');
  const relayKills = await judged('kill');
  assert.equal(relayKills.passed, true, JSON.stringify(relayKills.checks.filter((c) => c.status !== 'passed')));
  assert.deepEqual(exercised(relayKills), { SessionStart: true, Stop: true });
  assert.deepEqual(await outerCells({ 'outer-timeout': timeout, 'outer-kill': relayKills }), ['passed', 'passed']);
  const kill = (pid, event, argv) => ({ at: 2000, pid, event, ...(argv ? { argv } : {}) });
  const shimStop = await judged('kill', { kills: [kill(31, 'SessionStart', relayHookArgv('SessionStart')), kill(32, 'Stop', shimArgv('Stop'))] });
  assert.deepEqual(exercised(shimStop), { SessionStart: true, Stop: false });
  assert.deepEqual(shimStop.findings.outerFailure.uncreditedKills, [{ pid: 32, event: 'Stop', argv: shimArgv('Stop') }]);
  assert.deepEqual(await outerCells({ 'outer-timeout': timeout, 'outer-kill': shimStop }), ['passed', 'unknown']);
  const shimsOnly = await judged('kill', { kills: [kill(31, 'SessionStart', shimArgv('SessionStart')), kill(32, 'Stop', shimArgv('Stop'))] });
  assert.deepEqual(exercised(shimsOnly), { SessionStart: false, Stop: false });
  assert.deepEqual(failedChecks(shimsOnly), ['outer kill delivered']);
  assert.deepEqual(await outerCells({ 'outer-timeout': timeout, 'outer-kill': shimsOnly }), ['unknown', 'unknown']);
  // A process naming relay.js only as a later argument, and an agy kill record with no command, exercise nothing either.
  const other = await judged('kill', { kills: [kill(41, 'Stop', ['/usr/bin/tail', '-f', RELAY_BIN, 'hook', 'Stop']), kill(42, 'SessionStart')] });
  assert.deepEqual(exercised(other), { SessionStart: false, Stop: false });
  // The script position is read as the survivor scan reads it.
  assert.equal(programIndex(relayHookArgv('Stop'), [RELAY_BIN]), 1);
  assert.equal(programIndex([RELAY_BIN, 'hook'], [RELAY_BIN]), 0);
  assert.equal(programIndex(shimArgv('Stop'), [RELAY_BIN]), -1);
});

test('the agy schedule verdict keys each event\'s kind, and a mixed schedule whose every dispatch is interpretable passes as evidence', async () => {
  // Break caught: serial SessionStart beside parallel Stop failing the run, when the spec makes it a valid observation.
  const { judgeRun } = await load('verdict.mjs');
  const { PROBES } = await load('agy.mjs');
  const pair = (event, a, b) => [{ label: 'a', event, start: a, end: a + 2000 }, { label: 'b', event, start: b, end: b + 2000 }];
  const judged = (schedule, expect = PROBES.schedule.expect()) => {
    const base = passingRun();
    return judgeRun({ ...base, subs: [], native: [], requests: [], work: [], schedule, meta: { ...base.meta, harness: 'agy', probe: 'schedule', expect } });
  };
  const status = (verdict) => verdict.checks.find((c) => c.name === 'schedule')?.status;
  const mixed = judged([...pair('SessionStart', 0, 2001), ...pair('Stop', 10000, 10003)]);
  assert.equal(mixed.passed, true, JSON.stringify(mixed.checks.filter((c) => c.status !== 'passed')));
  assert.equal(mixed.findings.schedule.kind, 'mixed');
  assert.deepEqual(mixed.findings.schedule.events, { SessionStart: 'serial', Stop: 'parallel' });
  const same = judged([...pair('SessionStart', 0, 3), ...pair('Stop', 10000, 10003)]);
  assert.deepEqual([status(same), same.findings.schedule.kind, same.findings.schedule.events], ['passed', 'parallel', { SessionStart: 'parallel', Stop: 'parallel' }]);
  const twoStops = judged([...pair('SessionStart', 0, 3), ...pair('Stop', 10000, 10003), ...pair('Stop', 20000, 22001)]);
  assert.deepEqual([status(twoStops), twoStops.findings.schedule.events.Stop], ['passed', 'mixed']);
  assert.equal(status(judged([...pair('SessionStart', 0, 3), ...pair('Stop', 10000, 11500)])), 'failed', 'an unclear dispatch is not interpretable');
  assert.equal(status(judged([...pair('SessionStart', 0, 3), ...pair('Stop', 10000, 10003).slice(0, 1)])), 'failed', 'an unpaired dispatch is not interpretable');
  const missing = judged(pair('SessionStart', 0, 3));
  assert.deepEqual([status(missing), missing.findings.schedule.events.Stop], ['failed', 'uninterpretable']);
  // Claude Code and Codex keep their one-kind rule.
  const oneKind = judged([...pair('SessionStart', 0, 2001), ...pair('Stop', 10000, 10003)], { schedule: { events: ['SessionStart', 'Stop'], labels: ['a', 'b'], holdMs: 2000 } });
  assert.deepEqual([status(oneKind), oneKind.findings.schedule.events], ['failed', undefined]);
});

test('the inject recorder draws a fresh marker per call and appends its timeline line before agy can read the reply', async (t) => {
  // Break caught: a reused marker, or a reply sent before (or without) its timeline line, so append order no longer says which request followed (C3).
  const { records } = await load('verdict.mjs');
  const { MARKER_PATTERN } = await load('gemini-stub.mjs');
  const logs = realpathSync(scratch(t)), fifo = join(logs, 'timeline.fifo');
  // A FIFO with no reader holds the recorder's append, so a reply that arrives before the test reads the line was sent first.
  assert.equal(spawnSync('mkfifo', [fifo], { env: { PATH: '/usr/bin:/bin', HOME: logs } }).status, 0);
  const call = async (invocationNum) => {
    const payload = { hookEventName: 'PreInvocation', conversationId: 'conv-1', invocationNum, initialNumSteps: 1 };
    const child = spawn(process.execPath, [join(dir, 'subscriber.mjs'), logs, 'inject', 'pre', fifo], { env: { PATH: '/usr/bin:/bin', HOME: logs }, stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    const closed = once(child, 'close');
    child.stdin.end(JSON.stringify(payload));
    await delay(800);
    assert.equal(stdout, '', 'no reply before the timeline line is written');
    const reading = readFile(fifo, 'utf8');
    const [code] = await closed;
    // A recorder that never appended leaves the reader waiting on a writer: open and close one so it reads nothing.
    await delay(200);
    try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); } catch {}
    const lines = (await reading).split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.equal(code, 0);
    assert.equal(lines.length, 1);
    return { line: lines[0], reply: JSON.parse(stdout), payload };
  };
  const calls = [await call(0), await call(1)];
  for (const { line, reply, payload } of calls) {
    assert.deepEqual(Object.keys(line).sort(), ['at', 'event', 'id', 'marker', 'payloadFile', 'source']);
    assert.deepEqual([line.source, line.event], ['native', 'PreInvocation']);
    assert.match(line.id, /^[0-9a-f]{16}$/);
    assert.deepEqual(line.marker.match(new RegExp(MARKER_PATTERN.source, 'g')), [line.marker]);
    assert.ok(line.marker.includes(line.id));
    assert.deepEqual(Object.keys(reply), ['injectSteps']);
    assert.equal(reply.injectSteps.length, 1);
    assert.ok(reply.injectSteps[0].systemMessage.systemMessage.includes(line.marker), 'agy\'s injectSteps systemMessage carries the marker');
    const record = JSON.parse(readFileSync(join(logs, line.payloadFile), 'utf8'));
    assert.deepEqual({ ...record, inject: undefined }, { ...payload, inject: undefined });
    assert.deepEqual(record.inject, { label: 'pre', id: line.id, marker: line.marker });
  }
  assert.notEqual(calls[0].line.marker, calls[1].line.marker);
  assert.deepEqual(records(logs).map(({ mode, kind, event }) => [mode, kind, event]), [['inject', 'pre', 'PreInvocation'], ['inject', 'pre', 'PreInvocation']]);
  const bare = sub(logs, ['inject', 'pre'], JSON.stringify({ hookEventName: 'PreInvocation' }));
  assert.notEqual(bare.status, 0, 'inject without a TIMELINE fails and replies nothing');
  assert.equal(bare.stdout, '');
});

/**
 * A recorded preinvocation run on disk, written in timeline order from `steps`: `{ fire: {invocationNum, conversationId?} }`
 * is an inject call (its native record and its timeline line), `{ main: [i, …] }` a main request carrying fire i's marker
 * (in order), `{ aux: [i, …] }` an auxiliary request. `{ main: …, unlogged: true }` leaves the request's file out.
 */
async function preInvocationRun(t, steps) {
  const { PROBES } = await load('agy.mjs');
  const run = realpathSync(scratch(t)), M = 'abc123';
  for (const name of ['subs', 'native', 'requests', 'work', 'state']) mkdirSync(join(run, name), { recursive: true });
  const write = (path, value) => writeFileSync(join(run, path), typeof value === 'string' ? value : JSON.stringify(value));
  const lines = [], markers = [];
  let clock = 10000, pid = 200, n = 0;
  for (const step of steps) {
    clock += 100;
    if (step.fire) {
      pid += 1;
      const id = (markers.length + 1).toString(16).padStart(16, '0'), marker = `RELAY-PROBE-MARKER-pre-${id}`;
      markers.push(marker);
      const payloadFile = `${clock}-${pid}-inject-pre-PreInvocation.json`;
      write(`native/${payloadFile}`, { hookEventName: 'PreInvocation', conversationId: step.fire.conversationId ?? 'conv-1', invocationNum: step.fire.invocationNum,
        initialNumSteps: 1, inject: { label: 'pre', id, marker } });
      lines.push({ source: 'native', event: 'PreInvocation', id, marker, payloadFile, at: clock });
    } else {
      n += 1;
      const main = step.main !== undefined;
      const texts = ['probe preinvocation', ...(step.main ?? step.aux).map((i) => `PreInvocation probe marker ${markers[i]}`)];
      if (!step.unlogged) write(`requests/model-${n}.json`, { route: 'r', model: main ? MAIN_MODEL : 'lite', main, body: { contents: texts.map((text) => ({ role: 'user', parts: [{ text }] })) } });
      lines.push({ source: 'model', n, main, at: clock });
    }
  }
  write('probe.json', { schema: 1, harness: 'agy', version: '1.6.1', sessionMode: 'interactive', platform: 'linux', probe: 'preinvocation', marker: M,
    relay: { checkout: '/r', bin: RELAY_BIN, commit: 'f'.repeat(40), dirty: false }, stateDir: join(run, 'state'), expect: PROBES.preinvocation.expect({ marker: M }) });
  write('timeline.jsonl', lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
  for (const [name, value] of [['survivors.json', []], ['lifetimes.json', []], ['kills.json', []], ['reap.json', { status: 0, stdout: '', stderr: '' }]]) write(name, value);
  return { run, markers };
}

const preInvocation = async (t, steps) => {
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const verdict = judgeRun(loadRun((await preInvocationRun(t, steps)).run));
  return { verdict, status: verdict.checks.find((c) => c.name === 'preinvocation')?.status, found: verdict.findings.preInvocation };
};
const deliveries = (found) => found.fires.map((fire) => [fire.invocationNum, fire.request, fire.delivery]);

test('preinvocation pairs each native line with the next main request in append order, skipping auxiliary ones, and records persistence', async (t) => {
  // Break caught: a marker credited to a request it did not precede, or an auxiliary title request taken as the paired call.
  const clean = await preInvocation(t, [{ fire: { invocationNum: 0 } }, { aux: [] }, { main: [0] }, { fire: { invocationNum: 1 } }, { main: [0, 1] }]);
  assert.equal(clean.verdict.passed, true, JSON.stringify(clean.verdict.checks.filter((c) => c.status !== 'passed')));
  assert.deepEqual(deliveries(clean.found), [[0, 2, 'delivered'], [1, 3, 'delivered']]);
  assert.deepEqual(clean.found.fires.map((fire) => fire.initialNumSteps), [1, 1]);
  assert.deepEqual(clean.found.unpairedRequests, []);
  assert.deepEqual(clean.found.persistence, [{ request: 2, earlier: [], carried: [] }, { request: 3, earlier: [clean.found.fires[0].marker], carried: [clean.found.fires[0].marker] }]);
  assert.deepEqual([clean.found.firedBeforeEveryCall, clean.found.everyMarkerReached], [true, true]);
  const dropped = await preInvocation(t, [{ fire: { invocationNum: 0 } }, { main: [0] }, { fire: { invocationNum: 1 } }, { main: [1] }]);
  assert.deepEqual(dropped.found.persistence[1].carried, [], 'an earlier marker that did not persist is recorded');
  assert.equal(dropped.status, 'passed');
});

test('preinvocation records a marker that missed its paired request but reached a later one as late delivery, never delivered', async (t) => {
  // Break caught: pairing that accepts a marker found in any later request as delivered.
  const late = await preInvocation(t, [{ fire: { invocationNum: 0 } }, { main: [] }, { fire: { invocationNum: 1 } }, { main: [0, 1] }]);
  assert.deepEqual(deliveries(late.found), [[0, 1, 'late'], [1, 2, 'delivered']]);
  assert.deepEqual(late.found.fires[0].lateIn, 2);
  assert.deepEqual([late.found.firedBeforeEveryCall, late.found.everyMarkerReached], [true, false]);
  assert.equal(late.status, 'passed', 'late delivery is an observation, not a failed run');
  const missing = await preInvocation(t, [{ fire: { invocationNum: 0 } }, { main: [] }, { main: [] }]);
  assert.deepEqual(deliveries(missing.found), [[0, 1, 'missing']]);
});

test('preinvocation accounts for every main request once, recording unpaired requests and native lines as facts, and refuses two conversations', async (t) => {
  // Break caught: an unpaired request credited to an earlier fire, or another conversation's requests judged as this run's.
  const unpaired = await preInvocation(t, [{ main: [] }, { fire: { invocationNum: 0 } }, { main: [0] }, { fire: { invocationNum: 1 } }]);
  assert.equal(unpaired.status, 'passed');
  assert.deepEqual(unpaired.found.unpairedRequests, [1]);
  assert.deepEqual(deliveries(unpaired.found), [[0, 2, 'delivered'], [1, null, 'unpaired']]);
  assert.deepEqual([unpaired.found.firedBeforeEveryCall, unpaired.found.everyMarkerReached], [false, false]);
  const doubled = await preInvocation(t, [{ fire: { invocationNum: 0 } }, { fire: { invocationNum: 0 } }, { main: [1] }]);
  assert.deepEqual(deliveries(doubled.found), [[0, null, 'unpaired'], [0, 1, 'delivered']]);
  const none = await preInvocation(t, [{ main: [] }, { main: [] }]);
  assert.deepEqual([none.status, none.found.fires, none.found.unpairedRequests, none.found.firedBeforeEveryCall], ['passed', [], [1, 2], false]);
  const two = await preInvocation(t, [{ fire: { invocationNum: 0 } }, { main: [0] }, { fire: { invocationNum: 0, conversationId: 'conv-2' } }, { main: [0, 1] }]);
  assert.equal(two.status, 'failed');
  assert.deepEqual(two.found.conversations, ['conv-1', 'conv-2']);
  const unlogged = await preInvocation(t, [{ fire: { invocationNum: 0 } }, { main: [0], unlogged: true }]);
  assert.deepEqual([unlogged.status, deliveries(unlogged.found)], ['failed', [[0, 1, 'unread']]]);
});

test('the agy outer probes hang a subscriber on both events with no tool file to read, and preinvocation puts one inject recorder on PreInvocation', async (t) => {
  // Break caught: an outer verdict waiting on a guarded tool call agy never makes, or a PreInvocation recorder writing to another timeline.
  const { probeConfigs, admitConfigs, probeSettings } = await load('cli.mjs');
  const agy = await load('agy.mjs');
  const candidate = await candidateRuntime();
  const run = realpathSync(scratch(t));
  const dirs = Object.fromEntries(['subs', 'native', 'cfg', 'bin'].map((name) => [name, join(run, name)]));
  const ctx = { marker: 'm', dirs, root: run, node: process.execPath, sub: join(dir, 'subscriber.mjs'), timeline: join(run, 'timeline.jsonl') };
  for (const name of ['outer-timeout', 'outer-kill', 'preinvocation']) {
    admitConfigs({ candidate, harness: 'agy', kinds: agy.KINDS, relay: true, configs: probeConfigs({ definition: agy.PROBES[name], ctx, harness: 'agy', dirs }) });
  }
  for (const mode of ['timeout', 'kill']) {
    const { outer } = agy.PROBES[`outer-${mode}`].expect(ctx);
    assert.deepEqual([outer.mode, outer.events, outer.file], [mode, ['SessionStart', 'Stop'], undefined]);
  }
  assert.deepEqual(agy.PROBES.preinvocation.expect(ctx), { preinvocation: { event: 'PreInvocation' } });
  const { agyGroup } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/agy-hooks.mjs')).href);
  const { table } = agyGroup(probeSettings({ module: agy, definition: agy.PROBES.preinvocation, ctx, candidate, harness: 'agy', node: process.execPath, relayBin: join(root, 'bin/relay.js'), subscribersPath: join(dirs.cfg, 'subscribers.json') }));
  assert.equal(table.PreInvocation.length, 1);
  assert.equal(table.PreInvocation[0].command, [process.execPath, ctx.sub, dirs.native, 'inject', 'pre', ctx.timeline].map((word) => `'${word}'`).join(' '));
});

test('fake agy outer-timeout and outer-kill runs through cli.mjs record the hooks\' state directory and credit only kills of relay itself', { skip: !hasTmux, timeout: 240000 }, async (t) => {
  // Break caught: the outer probes' producer: the watcher's kill records, the recorded RELAY_STATE_DIR and the unwrapped command (Review Focus 3, 10).
  const { runProbe } = await load('cli.mjs');
  const { programIndex } = await load('verdict.mjs');
  const path = fakeRunDir(t);
  const results = {};
  for (const mode of ['timeout', 'kill']) {
    const output = join(path, mode);
    const verdict = await runProbe({ harness: 'agy', probe: `outer-${mode}`, output, harnessBin: fakeElf(join(path, 'agy')), hostEnv: { HOME: path },
      harnessExec: () => [process.execPath, FAKE_AGY, MAIN_MODEL], network: () => ['lo'] });
    const record = JSON.parse(readFileSync(join(output, 'probe.json'), 'utf8'));
    assert.equal(record.stateDir, join(output, 'state'), 'the RELAY_STATE_DIR agyEnvironment gave the session');
    assert.equal(record.relay.bin, join(root, 'bin/relay.js'));
    assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
    assert.deepEqual(exercised(verdict), { SessionStart: true, Stop: true });
    if (mode === 'kill') {
      const kills = JSON.parse(readFileSync(join(output, 'kills.json'), 'utf8'));
      assert.ok(kills.length >= 2);
      for (const kill of kills) assert.equal(programIndex(kill.argv, [record.relay.bin]), 1, JSON.stringify(kill));
    }
    results[`outer-${mode}`] = verdict;
  }
  assert.deepEqual(results['outer-timeout'].findings.outerFailure.behaviour.split('; ').map((part) => part.split(':')[0]), ['SessionStart', 'Stop']);
});

test('a fake agy preinvocation run through cli.mjs injects each marker before its main request and pairs it in append order', { skip: !hasTmux, timeout: 180000 }, async (t) => {
  // Break caught: a PreInvocation verdict with no producer: the inject recorder's reply, its timeline line and the stand-in's model lines must give what pairing reads.
  const { runProbe } = await load('cli.mjs');
  const path = fakeRunDir(t), output = join(path, 'run');
  const verdict = await runProbe({ harness: 'agy', probe: 'preinvocation', output, harnessBin: fakeElf(join(path, 'agy')), hostEnv: { HOME: path },
    harnessExec: () => [process.execPath, FAKE_AGY, MAIN_MODEL], network: () => ['lo'] });
  assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
  const found = verdict.findings.preInvocation;
  assert.deepEqual(found.fires.map((fire) => [fire.invocationNum, fire.delivery]), [[0, 'delivered'], [1, 'delivered']]);
  assert.deepEqual([found.firedBeforeEveryCall, found.everyMarkerReached, found.unpairedRequests], [true, true, []]);
  assert.deepEqual(found.persistence[1].carried, [found.fires[0].marker]);
  const order = timelineOf(join(output, 'timeline.jsonl')).map((line) => line.source === 'model' ? `model ${line.main}` : line.source);
  assert.deepEqual(order, ['driver', 'native', 'model true', 'model false', 'native', 'model true']);
});

for (const mode of ['timeout', 'kill']) {
  test(`a fake agy print outer-${mode} run exercises both events and waits past agy's exit for relay's containment`, { timeout: 120000 }, async (t) => {
    // Break caught: a print run that ends its watch when agy exits, so a subscriber still being contained reads as a survivor.
    const { runProbe } = await load('cli.mjs');
    const { PROBES } = await load('agy.mjs');
    const path = fakeRunDir(t), output = join(path, 'run');
    const verdict = await runProbe({ harness: 'agy', probe: `outer-${mode}`, mode: 'print', output, harnessBin: fakeElf(join(path, 'agy')), hostEnv: { HOME: path },
      harnessExec: () => [process.execPath, FAKE_AGY, MAIN_MODEL], network: () => ['lo'] });
    assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
    assert.deepEqual(exercised(verdict), { SessionStart: true, Stop: true });
    const [turn] = PROBES[`outer-${mode}`].print.turns({ marker: 'm' });
    assert.ok(turn.settleMs >= PROBES[`outer-${mode}`].expect().outer.maxLifetimeMs, 'the driver watches for at least the containment bound after agy exits');
  });
}
