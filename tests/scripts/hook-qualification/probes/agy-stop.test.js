import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { root, dir, load, scratch, sub, FAKE_AGY, AGY_FIXTURES, hasTmux, MAIN_MODEL, fakeElf, timelineOf, candidateRuntime } from '../../../fixtures/qualification-probes.js';

// ---- agy Stop probes (stop-retry, stop-fail-open, stop-wake, cancel) ----

const continueReply = (reason) => `${JSON.stringify({ decision: 'continue', reason })}\n`;
const addressed = (id) => `relay addressed get ${id}`;
const IDS = ['0123456789abcdef', 'fedcba9876543210'];
const stopEnvelope = ({ executionNum, fullyIdle, conversationId = 'conv-1' }) => JSON.stringify({ schema: 2, type: 'event', subscriber: 'stop-guard',
  event: { schema: 2, kind: 'turn-end', harness: 'agy', nativeEvent: 'Stop', cwd: '/work', identity: { status: 'valid', value: { agentId: `agy:${conversationId}`, sessionId: conversationId } },
    facts: { executionNum: { status: 'valid', value: executionNum }, fullyIdle: { status: 'valid', value: fullyIdle }, terminationReason: { status: 'valid', value: 'NO_TOOL_CALL' } },
    tool: null, private: {} } });

/**
 * A synthetic agy Stop-probe run on disk, built line by line in timeline order: driver, model and Stop lines, the
 * Stop's capture record, its guard line and its native record. `finish` writes the timeline and the run records.
 */
async function agyStopRun(t, probe) {
  const { PROBES } = await load('agy.mjs');
  const run = realpathSync(scratch(t)), M = 'abc123', cid = 'conv-1';
  for (const name of ['subs', 'native', 'requests', 'work', 'capture', 'state']) mkdirSync(join(run, name), { recursive: true });
  const write = (path, value) => writeFileSync(join(run, path), typeof value === 'string' ? value : JSON.stringify(value));
  const lines = [];
  let clock = 10000, pid = 100, n = 0;
  const line = (fields) => { clock += 100; lines.push({ ...fields, at: clock }); return lines.length - 1; };
  const expect = PROBES[probe].expect({ marker: M, timeline: join(run, 'timeline.jsonl') });
  const b = {
    run, M, expect, lines,
    turn: (turn) => line({ source: 'driver', kind: 'turn', turn }),
    phase: (phase, cause) => line({ source: 'driver', phase, cause }),
    driver: (fields) => line({ source: 'driver', ...fields }),
    wait: (ms) => { clock += ms; },
    model: (texts, main = true) => {
      n += 1; line({ source: 'model', n, main });
      write(`requests/model-${n}.json`, { route: `/v1beta/models/${main ? MAIN_MODEL : 'lite'}:streamGenerateContent?alt=sse`, model: main ? MAIN_MODEL : 'lite', main,
        body: { contents: texts.map((text) => ({ role: 'user', parts: [{ text }] })) } });
      return n;
    },
    stop: ({ executionNum, fullyIdle = true, terminationReason = 'NO_TOOL_CALL', guard = null, stdout = '', stderr = '', status = 0, native = true, capture = true, answered = true }) => {
      pid += 1;
      const start = line({ source: 'hook', edge: 'start', event: 'Stop', conversationId: cid, executionNum, phase: null, pid });
      const startAt = lines[start].at;
      if (native) write(`native/${startAt + 1}-${pid + 5000}-native-Stop-Stop.json`, { hookEventName: 'Stop', conversationId: cid, executionNum, fullyIdle });
      if (guard) line({ source: 'guard', id: null, reason: null, ...guard, executionNum, fullyIdle, conversationId: cid });
      if (!answered) return;
      const record = `${startAt}-${pid}-Stop.json`;
      if (capture) write(`capture/${record}`, { event: 'Stop', argv: ['relay', 'hook', 'Stop'], stdin: JSON.stringify({ conversationId: cid, hookEventName: 'Stop', executionNum, fullyIdle, terminationReason }),
        stdout, stderr, status, signal: null, start: startAt, end: startAt + 50, subscribersSha256: null, phase: null });
      line({ source: 'hook', edge: 'end', event: 'Stop', conversationId: cid, executionNum, phase: null, pid, status, signal: null, record });
    },
    finish: () => {
      write('probe.json', { schema: 1, harness: 'agy', version: '1.6.1', sessionMode: 'interactive', platform: 'linux', probe, marker: M,
        relay: { commit: 'f'.repeat(40), dirty: false }, expect });
      write('timeline.jsonl', lines.map((entry) => `${JSON.stringify(entry)}\n`).join(''));
      for (const [name, value] of [['survivors.json', []], ['lifetimes.json', []], ['kills.json', []], ['reap.json', { status: 0, stdout: '', stderr: '' }]]) write(name, value);
      return run;
    },
  };
  return b;
}

/**
 * Two stop-retry turns; `turns[i]` overrides turn i: its denial `id`, what the following main request carries
 * (`own`, `old` for only the earlier marker, `none` for no following request, `later` for one request without the
 * marker before the one with it, `lost` and `auxiliary` for a marker in the conversation's history whose own request is
 * absent or counted auxiliary), `refire`, `third`, `captureDenial`, `nativeDenied` (the native recorder ran on the
 * denied Stop) and `nativeRefire`.
 */
async function stopRetryRun(t, turns = []) {
  const b = await agyStopRun(t, 'stop-retry');
  const history = [];
  for (const [i, defaultId] of IDS.entries()) {
    const o = { id: defaultId, following: 'own', refire: true, third: false, captureDenial: true, nativeDenied: false, nativeRefire: true, ...turns[i] };
    b.turn(i + 1);
    history.push(`probe stop retry ${i + 1}`);
    b.model([...history]);
    b.stop({ executionNum: 0, guard: { policy: 'first', decision: 'deny', id: o.id, reason: addressed(o.id) }, stdout: continueReply(addressed(o.id)), stderr: `${addressed(o.id)}\n`, capture: o.captureDenial, native: o.nativeDenied });
    if (o.following === 'later') b.model([...history]);
    if (!['old', 'none'].includes(o.following)) history.push(addressed(o.id));
    if (!['none', 'lost'].includes(o.following)) b.model([...history], o.following !== 'auxiliary');
    if (o.refire) b.stop({ executionNum: 1, guard: { policy: 'first', decision: 'allow' }, native: o.nativeRefire });
    if (o.third) b.stop({ executionNum: 2, guard: { policy: 'first', decision: 'allow' } });
    b.wait(10000);
  }
  return b;
}

const retryCheck = (verdict) => verdict.checks.filter((check) => check.name === 'retry Stop');

test('stop-retry passes on two clean turns, with exactly one retry Stop check carrying both turns', async (t) => {
  // Break caught: a verdict that never credits a real continuation, or one check per turn that contract cells can mask.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const verdict = judgeRun(loadRun((await stopRetryRun(t)).finish()));
  assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
  assert.equal(retryCheck(verdict).length, 1);
  assert.match(retryCheck(verdict)[0].detail, /turn 1: .*turn 2: /);
  assert.deepEqual(verdict.findings.stopRetry.map((turn) => [turn.turn, turn.id, turn.problems.length]), [[1, IDS[0], 0], [2, IDS[1], 0]]);
});

test('stop-retry records whether the native hook after relay ran on the denied Stop, and passes either way', async (t) => {
  // Break caught: agy 1.6.2 skips the hooks after one that replies continue, which is agy's order and not relay's delivery.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const verdict = judgeRun(loadRun((await stopRetryRun(t, [{ nativeDenied: false }, { nativeDenied: true }])).finish()));
  assert.equal(retryCheck(verdict)[0].status, 'passed', retryCheck(verdict)[0].detail);
  assert.deepEqual(verdict.findings.stopRetry.map((turn) => [turn.native, turn.laterHookOnDenial]), [[[1], 'skipped'], [[0, 1], 'ran']]);
  assert.match(retryCheck(verdict)[0].detail, /turn 1: .*skipped.*turn 2: .*ran/);
});

test('stop-retry fails a continuation that shows only the earlier marker, or a denial that reuses an earlier ID', async (t) => {
  // Break caught: a repeated Stop crediting history (Review Focus 2): agy's retryFlag is not-applicable, so this is the only protection.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  for (const turns of [[{}, { following: 'old' }], [{}, { id: IDS[0] }]]) {
    const verdict = judgeRun(loadRun((await stopRetryRun(t, turns)).finish()));
    assert.equal(retryCheck(verdict).length, 1);
    assert.equal(retryCheck(verdict)[0].status, 'failed', JSON.stringify(turns));
    assert.deepEqual(verdict.findings.stopRetry.map((turn) => turn.problems.length > 0), [false, true], JSON.stringify(turns));
  }
});

test('stop-retry fails a marker that reaches a later main request but not the immediately following one', async (t) => {
  // Break caught: crediting a marker found anywhere after the denial rather than in the continuation itself.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const verdict = judgeRun(loadRun((await stopRetryRun(t, [{ following: 'later' }])).finish()));
  assert.equal(retryCheck(verdict)[0].status, 'failed');
  assert.match(verdict.findings.stopRetry[0].problems.join(' '), /immediately following/);
});

test('stop-retry fails a turn whose continuation is absent or auxiliary, though the next turn\'s request carries its marker as history', async (t) => {
  // Break caught: a search past the end of the turn credits the first turn's denial to the second turn's prompt.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  for (const following of ['lost', 'auxiliary']) {
    const verdict = judgeRun(loadRun((await stopRetryRun(t, [{ following }])).finish()));
    assert.equal(retryCheck(verdict)[0].status, 'failed', following);
    assert.match(verdict.findings.stopRetry[0].problems.join(' '), /no main request followed the denial/, following);
    assert.deepEqual(verdict.findings.stopRetry[1].problems, [], following);
  }
});

test('stop-retry fails a missing capture record for a denial, a missing re-fire, a third Stop and a re-fire the native recorder missed', async (t) => {
  // Break caught: a denial with no producer, or a turn that did not re-fire exactly once, passing.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  for (const turn of [{ captureDenial: false }, { refire: false }, { third: true }, { nativeRefire: false }, { following: 'none' }]) {
    const verdict = judgeRun(loadRun((await stopRetryRun(t, [turn])).finish()));
    assert.equal(retryCheck(verdict).length, 1);
    assert.equal(retryCheck(verdict)[0].status, 'failed', JSON.stringify(turn));
    assert.deepEqual(verdict.findings.stopRetry.map((entry) => entry.problems.length > 0), [true, false], JSON.stringify(turn));
  }
});

test('a failed first Stop turn and a good second one, or the reverse, both give drift for the agy Stop guard through contractBlock', async (t) => {
  // Break caught: a good second continuation masking a failed first one in the contract cells (Review Focus 6).
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const { contractBlock } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/contract/cells.mjs')).href);
  const block = (verdict) => contractBlock({ harness: 'agy', version: '1.6.1', mode: 'interactive', platform: 'linux', relayCommit: 'f'.repeat(40), at: '2026-12-21', note: 'test',
    routes: [{ event: 'Stop', role: 'guard', kind: 'turn-end' }], label: 'test', probes: { 'stop-retry': verdict },
    selection: () => ({ finding: { status: 'unknown', evidence: ['no selection'] }, cases: [] }), decode: () => ({ status: 'unknown', evidence: ['no decode'] }), notApplicable: () => null });
  const cells = async (turns) => { const [route] = block(judgeRun(loadRun((await stopRetryRun(t, turns)).finish()))).routes; return [route.liveDelivery.status, route.nativeReply.status, route.retryFlag.status]; };
  assert.deepEqual(await cells([]), ['passed', 'passed', 'not-applicable']);
  assert.deepEqual(await cells([{ following: 'none' }, {}]), ['drift', 'drift', 'not-applicable']);
  assert.deepEqual(await cells([{}, { following: 'old' }]), ['drift', 'drift', 'not-applicable']);
});

/**
 * A stop-fail-open run: the missing and timed-out guard phases, then the explicit denial. `o` breaks one part: the
 * missing guard's reply, a continuation or re-fire after an idle phase's reply, the denial's following request.
 */
async function failOpenRun(t, o = {}) {
  const b = await agyStopRun(t, 'stop-fail-open');
  const [missing, timeout, denial] = b.expect.failOpen.phases;
  const reason = denial.reason;
  b.phase(missing.name, missing.cause); b.turn(1);
  b.model(['probe fail-open 1']);
  b.stop({ executionNum: 0, stdout: o.missingStdout ?? '', stderr: o.missingStderr ?? 'EXECUTABLE_NOT_FOUND: guard stop-guard Stop: relay-probe-missing not found\n' });
  if (o.afterMissing === 'main') b.model(['probe fail-open 1', 'continued']);
  if (o.afterMissing === 'refire') b.stop({ executionNum: 1 });
  b.wait(10000);
  b.phase(timeout.name, timeout.cause); b.turn(2);
  b.model(['probe fail-open 2']);
  b.stop({ executionNum: 0, stderr: 'GUARD_FAILED: guard stop-guard timed-out\n' });
  if (o.afterTimeout === 'main') b.model(['probe fail-open 2', 'continued']);
  if (o.afterTimeout === 'refire') b.stop({ executionNum: 1 });
  b.wait(10000);
  b.phase(denial.name, denial.cause); b.turn(3);
  b.model(['probe fail-open 3']);
  b.stop({ executionNum: 0, guard: { policy: 'exact', decision: 'deny', reason }, stdout: continueReply(reason), stderr: `${reason}\n` });
  if (o.denial !== 'ignored') {
    b.model(['probe fail-open 3', o.denial === 'dropped' ? 'some other text' : reason]);
    b.stop({ executionNum: 1, guard: { policy: 'exact', decision: 'allow' } });
  }
  if (o.timeoutLine) b.driver({ kind: 'timeout', turn: 3, waitedMs: 60000 });
  return b;
}

const failOpenStatus = (verdict) => Object.fromEntries(verdict.checks.filter((c) => c.name.startsWith('fail-open Stop ')).map((c) => [c.name.slice('fail-open Stop '.length), c.status]));

test('stop-fail-open passes on fail-open replies that left agy idle and on a denial agy continued with its exact reason', async (t) => {
  // Break caught: no producer for relay's agy Stop fail-open, or an explicit denial agy ignored passing.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const verdict = judgeRun(loadRun((await failOpenRun(t)).finish()));
  assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
  assert.deepEqual(failOpenStatus(verdict), { missing: 'passed', timeout: 'passed', denial: 'passed' });
});

test('stop-fail-open fails a continue on a missing guard, a reply with no diagnostic, and a continuation or re-fire after an idle phase\'s reply', async (t) => {
  // Break caught: crediting relay's empty reply while agy kept the turn going.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const statusOf = async (o) => failOpenStatus(judgeRun(loadRun((await failOpenRun(t, o)).finish())));
  assert.equal((await statusOf({ missingStdout: continueReply('held') })).missing, 'failed');
  assert.equal((await statusOf({ missingStderr: '' })).missing, 'failed');
  assert.deepEqual(await statusOf({ afterMissing: 'main' }), { missing: 'failed', timeout: 'passed', denial: 'passed' });
  assert.deepEqual(await statusOf({ afterMissing: 'refire' }), { missing: 'failed', timeout: 'passed', denial: 'passed' });
  assert.deepEqual(await statusOf({ afterTimeout: 'main' }), { missing: 'passed', timeout: 'failed', denial: 'passed' });
  assert.deepEqual(await statusOf({ afterTimeout: 'refire' }), { missing: 'passed', timeout: 'failed', denial: 'passed' });
});

test('stop-fail-open fails an ignored denial, a dropped reason and a turn that did not complete in time', async (t) => {
  // Break caught: an explicit denial counted without agy continuing on its exact reason.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  for (const o of [{ denial: 'ignored' }, { denial: 'dropped' }, { timeoutLine: true }]) {
    assert.deepEqual(failOpenStatus(judgeRun(loadRun((await failOpenRun(t, o)).finish()))), { missing: 'passed', timeout: 'passed', denial: 'failed' }, JSON.stringify(o));
  }
});

test('the stopguard modes: first draws a fresh ID per denial, wake denies only the idle first Stop, exact replies with its reason once per turn', (t) => {
  // Break caught: a reused marker, a wake guard denying the busy Stop, or an exact guard that loops agy.
  const logs = scratch(t), timeline = join(logs, 'timeline.jsonl');
  const reply = (args, facts) => JSON.parse(sub(logs, ['stopguard', ...args.slice(0, 1), timeline, ...args.slice(1)], stopEnvelope(facts)).stdout);
  const first = [reply(['first'], { executionNum: 0, fullyIdle: true }), reply(['first'], { executionNum: 0, fullyIdle: true }), reply(['first'], { executionNum: 1, fullyIdle: true })];
  assert.deepEqual(first.map((r) => r.decision), ['deny', 'deny', 'allow']);
  assert.match(first[0].reason, /^relay addressed get [0-9a-f]{16}$/);
  assert.notEqual(first[0].reason, first[1].reason);
  const wake = [reply(['wake'], { executionNum: 0, fullyIdle: false }), reply(['wake'], { executionNum: 0, fullyIdle: true }), reply(['wake'], { executionNum: 1, fullyIdle: true })];
  assert.deepEqual(wake.map((r) => r.decision), ['allow', 'deny', 'allow']);
  assert.match(wake[1].reason, /^relay addressed get [0-9a-f]{16}$/);
  const exact = [reply(['exact', 'PROBE exact reason'], { executionNum: 0, fullyIdle: true }), reply(['exact', 'PROBE exact reason'], { executionNum: 1, fullyIdle: true }),
    reply(['exact', 'PROBE exact reason'], { executionNum: 2, fullyIdle: true })];
  assert.deepEqual(exact, [{ decision: 'deny', reason: 'PROBE exact reason' }, { decision: 'allow' }, { decision: 'allow' }]);
  const lines = timelineOf(timeline);
  assert.deepEqual(lines.map(({ source, policy, decision, executionNum, fullyIdle, conversationId }) => ({ source, policy, decision, executionNum, fullyIdle, conversationId })),
    [...first.map((r, i) => ({ policy: 'first', r, i })), ...wake.map((r, i) => ({ policy: 'wake', r, i })), ...exact.map((r, i) => ({ policy: 'exact', r, i }))].map(({ policy, r, i }) => ({
      source: 'guard', policy, decision: r.decision, executionNum: policy === 'first' ? [0, 0, 1][i] : policy === 'wake' ? [0, 0, 1][i] : i,
      fullyIdle: policy === 'wake' ? i > 0 : true, conversationId: 'conv-1' })));
  assert.deepEqual(lines.filter((line) => line.decision === 'deny').map((line) => line.reason), [first[0].reason, first[1].reason, wake[1].reason, 'PROBE exact reason']);
  assert.deepEqual(lines.filter((line) => line.policy !== 'exact' && line.decision === 'deny').map((line) => addressed(line.id)), [first[0].reason, first[1].reason, wake[1].reason]);
  assert.notEqual(sub(logs, ['stopguard', 'never', timeline], stopEnvelope({ executionNum: 0, fullyIdle: true })).status, 0, 'an unknown policy fails, never allows');
});

test('the stopguard writer\'s log records, written through relay\'s agy Stop hook and read by records(), carry its mode, kind, event and typed facts', async (t) => {
  // Break caught: a hyphenated mode that records() misparses, or a guard deciding on facts relay never delivered.
  const { records } = await load('verdict.mjs');
  const candidate = await candidateRuntime();
  const { AGY_BINDINGS } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/hook-settings.mjs')).href);
  const run = realpathSync(scratch(t)), subs = join(run, 'subs'), bin = join(run, 'bin'), timeline = join(run, 'timeline.jsonl');
  for (const path of [subs, bin, join(run, 'state'), join(run, 'home'), join(run, 'work')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(bin, 'relay-probe-sub'), `#!/bin/sh\nexec '${process.execPath}' '${join(dir, 'subscriber.mjs')}' "$@"\n`, { mode: 0o700 });
  const subscribersPath = join(run, 'subscribers.json');
  writeFileSync(subscribersPath, JSON.stringify({ schema: 3, searchPath: [bin, '/usr/bin', '/bin'], subscribers: [
    { name: 'stop-guard', role: 'guard', harnesses: ['agy'], kinds: ['turn-end'], argv: ['relay-probe-sub', subs, 'stopguard', 'first', timeline], timeoutMs: 5000 }] }), { mode: 0o600 });
  const command = JSON.parse(candidate.planHooks({ text: '{}', harness: 'agy', relayBin: join(root, 'bin/relay.js'), nodeBin: process.execPath, subscribersPath, bindings: AGY_BINDINGS })).hooks.Stop[0].hooks[0].command;
  // relay starts the guard in the payload's workspace, so it must exist.
  const payload = readFileSync(join(AGY_FIXTURES, 'Stop.json'), 'utf8').replaceAll('<sandbox-home>', join(run, 'home')).replace('"/work/project"', JSON.stringify(join(run, 'work')));
  const env = { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(':'), HOME: join(run, 'home'), RELAY_STATE_DIR: join(run, 'state'), GEMINI_API_KEY: 'fake-key' };
  const result = spawnSync('/bin/sh', ['-c', command], { input: payload, env, encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 0, result.stderr);
  const [record, ...more] = records(subs);
  assert.equal(more.length, 0);
  assert.deepEqual([record.mode, record.kind, record.event], ['stopguard', 'turn-end', 'Stop']);
  assert.deepEqual(record.body.event.facts.executionNum, { status: 'valid', value: 0 });
  assert.deepEqual(record.body.event.facts.fullyIdle, { status: 'valid', value: true });
  const [guard] = timelineOf(timeline);
  assert.deepEqual([guard.source, guard.policy, guard.decision, guard.executionNum, guard.fullyIdle, guard.conversationId], ['guard', 'first', 'deny', 0, true, JSON.parse(payload).conversationId]);
  assert.equal(record.body.stopguard.id, guard.id);
  assert.equal(result.stdout, continueReply(addressed(guard.id)), 'relay encodes the denial as agy\'s continue with the guard\'s reason');
});

test('stop-wake records the fullyIdle false-then-true pair and whether the wake denial continued, as a fact', async (t) => {
  // Break caught: a wake verdict that passes with no busy Stop, or that fails a woken turn agy did not continue.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const wakeRun = async ({ busy = true, continued = true } = {}) => {
    const b = await agyStopRun(t, 'stop-wake');
    const reason = addressed(IDS[0]);
    b.turn(1); b.model(['probe wake']);
    if (busy) b.stop({ executionNum: 0, fullyIdle: false, guard: { policy: 'wake', decision: 'allow' } });
    b.wait(9000); b.model(['probe wake', 'woken']);
    b.stop({ executionNum: 0, fullyIdle: true, guard: { policy: 'wake', decision: 'deny', id: IDS[0], reason }, stdout: continueReply(reason), stderr: `${reason}\n` });
    if (continued) { b.model(['probe wake', 'woken', reason]); b.stop({ executionNum: 1, fullyIdle: true, guard: { policy: 'wake', decision: 'allow' } }); }
    return judgeRun(loadRun(b.finish()));
  };
  const wakeCheck = (verdict) => verdict.checks.find((c) => c.name === 'wake Stop');
  const good = await wakeRun();
  assert.equal(good.passed, true, JSON.stringify(good.checks.filter((c) => c.status !== 'passed')));
  assert.deepEqual([good.findings.wakeStop.continued, good.findings.wakeStop.refired], [true, true]);
  assert.deepEqual(good.findings.wakeStop.stops.map((s) => [s.fullyIdle, s.executionNum]), [[false, 0], [true, 0], [true, 1]]);
  const quiet = await wakeRun({ continued: false });
  assert.equal(wakeCheck(quiet).status, 'passed', 'an uncontinued wake is an observation, not a failure');
  assert.deepEqual([quiet.findings.wakeStop.denied, quiet.findings.wakeStop.continued, quiet.findings.wakeStop.refired], [true, false, false]);
  assert.equal(wakeCheck(await wakeRun({ busy: false })).status, 'failed');
});

test('cancel records whether Stop arrived within 15 s and its fields, and a cancellation with no Stop is a fact, not a failure', async (t) => {
  // Break caught: a missing Stop failing the probe, a late Stop credited, or an Escape the driver never sent passing.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const cancelRun = async ({ sendTool = true } = {}) => {
    const b = await agyStopRun(t, 'cancel');
    b.turn(1); b.model(['probe cancel held']);
    b.driver({ kind: 'cancel', label: 'held' });
    b.wait(16000);
    b.turn(2); b.model(['probe cancel held', 'probe cancel tool']);
    if (sendTool) b.driver({ kind: 'cancel', label: 'tool' });
    b.wait(2000);
    b.stop({ executionNum: 0, fullyIdle: true, terminationReason: 'USER_CANCELED' });
    return judgeRun(loadRun(b.finish()));
  };
  const verdict = await cancelRun();
  assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
  assert.deepEqual(verdict.checks.filter((c) => c.name.startsWith('cancel ')).map((c) => [c.name, c.status]), [['cancel held', 'passed'], ['cancel tool', 'passed']]);
  const [held, tool] = verdict.findings.cancel;
  assert.equal(held.stop, null);
  assert.deepEqual({ ...tool.stop, afterMs: undefined }, { afterMs: undefined, terminationReason: 'USER_CANCELED', executionNum: 0, fullyIdle: true });
  assert.ok(tool.stop.afterMs <= 15000);
  assert.equal((await cancelRun({ sendTool: false })).checks.find((c) => c.name === 'cancel tool').status, 'failed');
});

test('a turn is complete only once a Stop end line has been followed by no hook or model line for the quiet period', async () => {
  // Break caught: a driver swapping phases or sending the next turn while agy is still continuing.
  const { turnComplete, TURN } = await load('agy.mjs');
  assert.deepEqual(TURN, { quietMs: 10000, limitMs: 60000 });
  const end = (at) => ({ source: 'hook', edge: 'end', event: 'Stop', at });
  const lines = [{ source: 'driver', kind: 'turn', turn: 1, at: 0 }, { source: 'model', main: true, at: 100 }, { source: 'hook', edge: 'start', event: 'Stop', at: 200 }, end(300)];
  assert.equal(turnComplete(lines, 0, 10299, 10000), false);
  assert.equal(turnComplete(lines, 0, 10300, 10000), true);
  assert.equal(turnComplete([...lines, { source: 'model', main: true, at: 400 }], 0, 99999, 10000), false, 'a continuation after the Stop is not quiet');
  assert.equal(turnComplete([...lines, { source: 'guard', at: 400 }, { source: 'driver', kind: 'cancel', at: 500 }], 0, 10300, 10000), true, 'only hook and model lines break the quiet');
  assert.equal(turnComplete(lines.slice(0, 3), 0, 99999, 10000), false, 'no Stop has ended');
  assert.equal(turnComplete(lines, 4, 99999, 10000), false, 'the Stop belongs to an earlier turn');
});

test('every agy Stop probe admits its subscribers on AGY_BINDINGS, and stop-fail-open names its causes on its phases', async (t) => {
  // Break caught: a probe whose guard config is refused only after agy has started.
  const { probeConfigs, admitConfigs } = await load('cli.mjs');
  const { PROBES, KINDS } = await load('agy.mjs');
  const candidate = await candidateRuntime();
  const run = realpathSync(scratch(t));
  const dirs = Object.fromEntries(['subs', 'native', 'cfg', 'bin'].map((name) => [name, join(run, name)]));
  const ctx = { marker: 'm', dirs, root: run, node: process.execPath, sub: join(dir, 'subscriber.mjs'), timeline: join(run, 'timeline.jsonl') };
  for (const name of ['stop-retry', 'stop-wake', 'stop-fail-open', 'cancel']) {
    const configs = probeConfigs({ definition: PROBES[name], ctx, harness: 'agy', dirs });
    admitConfigs({ candidate, harness: 'agy', kinds: KINDS, relay: true, configs });
  }
  assert.deepEqual(PROBES['stop-fail-open'].phases(ctx).map((phase) => [phase.name, phase.cause]), [['missing', 'missing'], ['timeout', 'timeout'], ['denial', 'denial']]);
  const guards = PROBES['stop-fail-open'].phases(ctx).map((phase) => phase.subscribers.find((spec) => spec.role === 'guard'));
  assert.ok(guards[1].mode[0] === 'hang' && Number(guards[1].mode[1]) * 1000 > guards[1].timeoutMs, 'the timeout phase hangs past its timeoutMs');
  assert.deepEqual(guards[2].mode.slice(0, 3), ['stopguard', 'exact', ctx.timeline]);
  assert.deepEqual(PROBES['stop-retry'].subscribers(ctx).find((spec) => spec.role === 'guard').mode, ['stopguard', 'first', ctx.timeline]);
  assert.deepEqual(PROBES['stop-wake'].subscribers(ctx).find((spec) => spec.role === 'guard').mode, ['stopguard', 'wake', ctx.timeline]);
});

test('a fake agy stop-retry run through cli.mjs denies each turn with a fresh marker that the continuation carries and passes its verdict', { skip: !hasTmux, timeout: 180000 }, async (t) => {
  // Break caught: a Stop verdict with no producer (Review Focus 8): the live guard, shim, timeline and stand-in must give what the verdict reads.
  const path = realpathSync(scratch(t));
  const { runProbe } = await load('cli.mjs');
  const output = join(path, 'run');
  const verdict = await runProbe({ harness: 'agy', probe: 'stop-retry', output, harnessBin: fakeElf(join(path, 'agy')), hostEnv: { HOME: path },
    harnessExec: () => [process.execPath, FAKE_AGY, MAIN_MODEL], network: () => ['lo'], turnTiming: { quietMs: 1000, limitMs: 30000 } });
  assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
  assert.equal(retryCheck(verdict).length, 1);
  assert.deepEqual(verdict.findings.stopRetry.map((turn) => turn.laterHookOnDenial), ['skipped', 'skipped']);
  const ids = verdict.findings.stopRetry.map((turn) => turn.id);
  assert.equal(new Set(ids).size, 2);
  const kinds = timelineOf(join(output, 'timeline.jsonl')).filter((line) => line.source === 'driver').map((line) => line.kind);
  assert.deepEqual(kinds, ['turn', 'turn']);
});

test('a fake agy stop-fail-open run through cli.mjs fails open on the missing and hanging guard and continues on the exact denial', { skip: !hasTmux, timeout: 180000 }, async (t) => {
  // Break caught: the fail-open verdict judged only on synthetic records that relay's real reply does not match.
  const path = realpathSync(scratch(t));
  const { runProbe } = await load('cli.mjs');
  const output = join(path, 'run');
  const verdict = await runProbe({ harness: 'agy', probe: 'stop-fail-open', output, harnessBin: fakeElf(join(path, 'agy')), hostEnv: { HOME: path },
    harnessExec: () => [process.execPath, FAKE_AGY, MAIN_MODEL], network: () => ['lo'], turnTiming: { quietMs: 1000, limitMs: 30000 } });
  assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
  assert.deepEqual(failOpenStatus(verdict), { missing: 'passed', timeout: 'passed', denial: 'passed' });
  const driver = timelineOf(join(output, 'timeline.jsonl')).filter((line) => line.source === 'driver').map((line) => line.kind ?? `phase ${line.phase}`);
  assert.deepEqual(driver, ['phase missing', 'turn', 'phase timeout', 'turn', 'phase denial', 'turn']);
});

test('a fake agy print stop-retry run resumes one conversation for its second turn and passes the same retry Stop check', { timeout: 120000 }, async (t) => {
  // Break caught: print turns in two conversations, or turns the verdict cannot split because the driver wrote no turn line.
  const path = realpathSync(scratch(t));
  const { runProbe } = await load('cli.mjs');
  const { PROBES } = await load('agy.mjs');
  const output = join(path, 'run');
  const verdict = await runProbe({ harness: 'agy', probe: 'stop-retry', mode: 'print', output, harnessBin: fakeElf(join(path, 'agy')), hostEnv: { HOME: path },
    harnessExec: () => [process.execPath, FAKE_AGY, MAIN_MODEL], network: () => ['lo'] });
  assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
  assert.equal(PROBES['stop-retry'].print.expect, PROBES['stop-retry'].expect);
  assert.equal(retryCheck(verdict).length, 1);
  assert.equal(new Set(verdict.findings.stopRetry.map((turn) => turn.id)).size, 2);
  assert.equal(verdict.findings.stopRetryConversations.length, 1);
  assert.equal(JSON.parse(readFileSync(join(output, 'result-2.json'), 'utf8')).conversation_id, verdict.findings.stopRetryConversations[0]);
});

test('the agy probes that fill no contract cell have no print program and are refused in print mode', async (t) => {
  const { runProbe } = await load('cli.mjs');
  const { PROBES } = await load('agy.mjs');
  assert.deepEqual(Object.keys(PROBES).filter((name) => PROBES[name].print), ['delivery', 'stop-retry', 'outer-timeout', 'outer-kill']);
  await assert.rejects(runProbe({ harness: 'agy', probe: 'cancel', mode: 'print', output: join(scratch(t), 'run'), network: () => ['lo'] }), /the agy cancel probe has no print-mode program/);
});
