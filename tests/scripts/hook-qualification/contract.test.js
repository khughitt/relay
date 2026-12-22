import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStore, recordCutovers, storePath, updateStore } from '../../../src/qualification/index.js';
import { bindingsFor } from '../../../src/install/hooks.js';
import { contractBlock, decodeFinding, liveCells } from '../../../scripts/hook-qualification/contract/cells.mjs';
import { absentIn, harnessSelection, routesFor } from '../../../scripts/hook-qualification/contract/probe.mjs';
import { selectHarnessSettings } from '../../../scripts/hook-qualification/contract/command.mjs';
import { runAttempt } from '../../../scripts/hook-qualification/contract/attempt.mjs';
import { recoverAlarm, watchPass } from '../../../scripts/hook-qualification/contract/watch.mjs';
import { pruneRuns, survivorsOf } from '../../../scripts/hook-qualification/contract/supervisor.mjs';
import { desktopNotifier, driftText, wiresRoute } from '../../../scripts/hook-qualification/contract/alarms.mjs';
import * as claude from '../../../scripts/hook-qualification/probes/claude.mjs';
import * as codex from '../../../scripts/hook-qualification/probes/codex.mjs';
import { prepareSelection } from '../../../scripts/hook-qualification/selection.mjs';
import { fireHooks } from '../../fixtures/hook-harness.mjs';
import { fixtureHost } from '../../fixtures/contract-host.js';
import { createProcessOps } from '../../../src/bus/proc.js';
import { detectHarnesses, harnessErrorHolds, HARNESS_ERROR, readVersion } from '../../../scripts/hook-qualification/contract/host.mjs';
import { ownedProcesses, versionIn } from '../../../scripts/hook-qualification/live.mjs';
import { relayHook } from '../../fixtures/six-routes.mjs';

const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const CONTRACT = join(root, 'scripts/hook-qualification/contract.mjs');
const VERSION = '2.1.336';
const scratch = (t) => { const dir = mkdtempSync(join(tmpdir(), 'relay-contract-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const check = (name, status, detail = `${name} detail`) => ({ name, status, detail });
const ok = [check('probe-record', 'passed'), check('relay-clean', 'passed'), check('cleanup', 'passed')];

/** One outer probe's findings: each named event exercised and contained unless its entry says otherwise. */
function outerFindings(events, extra = {}) {
  return { behaviour: 'blocks: the guarded tool call did not run', reached: Object.keys(events), boundMs: 5000, unattributed: [], unrecorded: [],
    events: Object.fromEntries(Object.entries(events).map(([event, entry]) => [event, { exercised: true, longestMs: 1000, unmeasured: 0, survivors: 0, incidents: 0, ...entry }])), ...extra };
}
/** Both outer probes of one run with the same findings; their run-wide checks are not what a cell reads. */
function outerProbes(events, extra = {}) {
  const probe = { passed: false, findings: { outerFailure: outerFindings(events, extra) }, checks: [...ok, check('outer timeout containment', 'failed'), check('cleanup', 'failed')] };
  return { 'outer-timeout': probe, 'outer-kill': probe };
}
const outerCell = (probes, event = 'Stop') => liveCells({ harness: 'codex', label: 'x', probes, route: { event, role: 'observer' }, kind: 'turn-end' }).outerFailure;

/** Probe verdicts of one print-mode run: some checks pass, some fail, one probe never finished. */
function verdicts() {
  const kinds = Object.values(claude.KINDS).filter((kind) => !['needs-input', 'needs-approval'].includes(kind));
  return {
    delivery: { passed: false, findings: { SessionStartContext: { size: 10000, outcome: 'intact' }, UserPromptSubmitContext: { size: 10000, outcome: 'missing' }, PreToolUseContext: { size: 10000, outcome: 'intact' },
      observed: { seen: kinds.filter((kind) => kind !== 'turn-error'), missing: ['turn-error'] } },
    checks: [...ok, check('context SessionStart', 'passed'), check('context UserPromptSubmit', 'failed', 'no 10000-character context'), check('context PreToolUse', 'passed'), check('prompt blocked', 'passed'),
      check('tool allowed', 'passed'), check('tool denied', 'passed'), check('observers', 'failed', 'missing turn-error')] },
    'stop-retry': { passed: true, findings: {}, checks: [...ok, check('retry Stop', 'passed'), check('model requests', 'passed')] },
    'outer-timeout': { error: 'timed out waiting for turn done' },
    'outer-kill': { passed: true, findings: { outerFailure: outerFindings({ SessionStart: {}, UserPromptSubmit: {}, PreToolUse: {}, Stop: {}, StopFailure: {}, SessionEnd: {} }) },
      checks: [...ok, check('outer kill containment', 'passed'), check('outer kill delivered', 'passed')] },
  };
}

/** The contract block one print-mode run of 2.1.336 writes from those verdicts. */
function printBlock(version = VERSION, at = '2026-12-04T10:05:00.000Z') {
  const label = 'contract probe fixture';
  return contractBlock({ harness: 'claude-code', version, mode: 'print', platform: process.platform, relayCommit: 'c'.repeat(40), at, note: 'fixture run',
    routes: routesFor('claude-code', claude, bindingsFor('claude-code')), label, probes: verdicts(),
    selection: (event) => event === 'SessionEnd' ? { finding: { status: 'unknown', evidence: ['case all: not shown FAIL'] }, cases: [] }
      : { finding: { status: 'passed', evidence: [`${event} PASS`] }, cases: event === 'SessionStart' ? ['resume', 'startup'] : event === 'PreToolUse' ? ['other'] : ['all'] },
    decode: (event) => event === 'StopFailure' ? { status: 'drift', evidence: ['decoded.facts.error: live object, timed string'] } : { status: 'passed', evidence: [`${event} decoded`] },
    notApplicable: (event) => absentIn('claude-code', 'print', event) });
}
const cell = (block, event, role, name) => block.routes.find((route) => route.event === event && route.role === role)?.[name];

test('one run writes cells of every status in one block, each judged on its own', () => {
  // Break caught: a run must leave a passed Stop retry flag beside drifted and unknown cells, and mark what print mode cannot show not-applicable.
  const block = printBlock();
  assert.equal(cell(block, 'Stop', 'guard', 'retryFlag').status, 'passed');
  assert.equal(cell(block, 'Stop', 'guard', 'liveDelivery').status, 'passed', 'the refused Stop reached the model');
  assert.equal(cell(block, 'SessionStart', 'notice', 'liveDelivery').status, 'passed');
  assert.equal(cell(block, 'UserPromptSubmit', 'notice', 'liveDelivery').status, 'drift');
  assert.equal(cell(block, 'StopFailure', 'observer', 'liveDelivery').status, 'drift');
  assert.equal(cell(block, 'StopFailure', 'observer', 'decode').status, 'drift');
  assert.equal(cell(block, 'SessionEnd', 'observer', 'selection').status, 'unknown');
  assert.equal(cell(block, 'PreToolUse', 'guard', 'outerFailure').status, 'unknown', 'the timeout probe never finished');
  for (const name of ['selection', 'decode', 'nativeReply', 'liveDelivery', 'outerFailure']) assert.equal(cell(block, 'Notification:idle_prompt', 'observer', name).status, 'not-applicable');
  assert.match(cell(block, 'Notification:permission_prompt', 'observer', 'liveDelivery').evidence[0], /-p shows no permission prompt/);
  assert.equal(cell(block, 'UserPromptSubmit', 'observer', 'retryFlag').status, 'not-applicable', 'retryFlag exists only on Stop');
  assert.equal(block.routes.find((route) => route.event === 'SessionStart' && route.role === 'notice').contextLimit, 10000);
  assert.equal(block.routes.find((route) => route.event === 'UserPromptSubmit' && route.role === 'notice').contextLimit, null);
  assert.deepEqual(block.routes.find((route) => route.event === 'PreToolUse' && route.role === 'guard').cases, ['other']);
  assert.deepEqual([...new Set(block.routes.flatMap((route) => ['selection', 'decode', 'liveDelivery', 'retryFlag', 'outerFailure'].map((name) => route[name].status)))].sort(),
    ['drift', 'not-applicable', 'passed', 'unknown']);
});

test('a PreToolUse guard passes delivery only with its context, its allow and its refusal, and records that context limit', () => {
  // Break caught: a guard whose record names no context limit can never qualify on an event that has a context channel.
  const guard = (mutate = () => {}) => { const probes = verdicts(); mutate(probes.delivery); return liveCells({ harness: 'claude-code', label: 'x', probes, route: { event: 'PreToolUse', role: 'guard' }, kind: 'before-tool' }); };
  const set = (name, status) => (delivery) => { delivery.checks.find((item) => item.name === name).status = status; };
  assert.deepEqual([guard().liveDelivery.status, guard().contextLimit], ['passed', 10000]);
  const clipped = guard((delivery) => { set('context PreToolUse', 'failed')(delivery); delivery.findings.PreToolUseContext.outcome = 'missing'; });
  assert.deepEqual([clipped.liveDelivery.status, clipped.contextLimit], ['drift', null]);
  for (const name of ['tool allowed', 'tool denied']) assert.equal(guard(set(name, 'failed')).liveDelivery.status, 'drift', name);
  assert.equal(guard((delivery) => { delivery.checks = delivery.checks.filter((item) => item.name !== 'context PreToolUse'); }).liveDelivery.status, 'unknown', 'a run that never measured it');
});

test('an event no hanging subscriber exercised reads unknown, whatever else the run did', () => {
  // Break caught: a Codex SessionEnd that ran only the quick observer marked drift by other events' hangs.
  const cell = outerCell(outerProbes({ Stop: { longestMs: 29900, survivors: 1 }, SessionEnd: { exercised: false, longestMs: null } }), 'SessionEnd');
  assert.equal(cell.status, 'unknown');
  assert.match(cell.evidence[0], /outer-timeout SessionEnd not exercised/);
});

test('an exercised event is judged on its own lifetime, survivors and reap incidents', () => {
  // Break caught: one event's orphan drifting a contained event, or a contained run hiding one event's orphan.
  const probes = outerProbes({ PreToolUse: { longestMs: 29900, survivors: 1, incidents: 1 }, Stop: { longestMs: 2000 } });
  const hung = outerCell(probes, 'PreToolUse');
  assert.equal(hung.status, 'drift');
  assert.match(hung.evidence[0], /outer-timeout PreToolUse drift: longest 29900 ms \(bound 5000 ms\), 1 survivor, 1 reap incident/);
  const contained = outerCell(probes, 'Stop');
  assert.equal(contained.status, 'passed');
  assert.match(contained.evidence[0], /outer-timeout Stop passed: longest 2000 ms \(bound 5000 ms\), 0 survivors, 0 reap incidents/);
  for (const entry of [{ longestMs: 5001 }, { survivors: 1 }, { incidents: 1 }]) assert.equal(outerCell(outerProbes({ Stop: entry })).status, 'drift', JSON.stringify(entry));
  assert.equal(outerCell(outerProbes({ Stop: { longestMs: 5000 } })).status, 'passed');
});

test('each Notification route is judged from its own matcher, never the other one', () => {
  // Break caught: a permission_prompt route passing on the idle_prompt subscriber's containment.
  const probes = outerProbes({ 'Notification:idle_prompt': {} });
  assert.equal(outerCell(probes, 'Notification:idle_prompt').status, 'passed');
  assert.equal(outerCell(probes, 'Notification:permission_prompt').status, 'unknown');
});

test('an outer probe with a dirty relay or a failed probe record writes no passed cell', () => {
  // Break caught: a run of uncommitted relay code recording containment for the committed one.
  for (const name of ['probe-record', 'relay-clean']) {
    const probes = outerProbes({ Stop: {} });
    probes['outer-timeout'] = { ...probes['outer-timeout'], checks: [...ok.filter((entry) => entry.name !== name), check(name, 'failed')] };
    assert.equal(outerCell(probes).status, 'unknown', name);
  }
});

test('an exercised event never passes on missing or unattributed evidence', () => {
  // Break caught: an orphan the run cannot place, or a scan that never ran, read as containment.
  const stray = outerCell(outerProbes({ Stop: {} }, { unattributed: ['survivor pid 77'] }));
  assert.equal(stray.status, 'drift');
  assert.match(stray.evidence[0], /survivor pid 77/);
  const unscanned = outerCell(outerProbes({ Stop: {} }, { unrecorded: ['survivor scan'] }));
  assert.equal(unscanned.status, 'unknown');
  assert.match(unscanned.evidence[0], /no survivor scan/);
  assert.equal(outerCell(outerProbes({ Stop: { longestMs: null, unmeasured: 1 } })).status, 'unknown');
  assert.equal(outerCell(outerProbes({ Stop: { longestMs: 29900, unmeasured: 1 } })).status, 'drift', 'a measured orphan stays drift');
  assert.equal(outerCell(outerProbes({ Stop: {} }), 'SubagentStop').status, 'unknown', 'never dispatched');
  const killless = outerProbes({ Stop: {} });
  killless['outer-kill'] = { ...killless['outer-kill'], findings: { outerFailure: outerFindings({ Stop: { exercised: false } }) } };
  assert.equal(outerCell(killless).status, 'unknown', 'one mode exercised is not a pass');
});

test('a completed attempt stores its block as an observation, reserved durably before launch', async (t) => {
  // Break caught: a crash after launch must leave a counted attempt, and the run's cells must reach the store.
  const dir = scratch(t), blockFile = join(dir, 'block.json');
  writeFileSync(blockFile, JSON.stringify(printBlock()));
  const { host, env } = fixtureHost({ root: dir, behaviour: { args: ['saw-store', storePath('claude-code', { HOME: dir, RELAY_STATE_DIR: join(dir, 'state') })] } });
  await runAttempt(host, { harness: 'claude-code', version: VERSION, mode: 'interactive', binary: '/usr/bin/true', by: 'manual: fixture', preflight: { ok: true } });
  const first = (await readStore(storePath('claude-code', env), 'claude-code')).attempts[VERSION].interactive[0];
  const seen = JSON.parse(readFileSync(join(first.runDir, 'store-at-launch.json'), 'utf8')).attempts[VERSION].interactive[0];
  assert.deepEqual({ outcome: seen.outcome, process: seen.process, by: seen.by }, { outcome: 'running', process: createProcessOps().handleOf(process.pid), by: 'manual: fixture' });

  const fresh = fixtureHost({ root: join(dir, 'b'), behaviour: { args: ['block', blockFile] } });
  const result = await runAttempt(fresh.host, { harness: 'claude-code', version: VERSION, mode: 'print', binary: '/usr/bin/true', by: 'watch', preflight: { ok: true } });
  assert.equal(result.outcome, 'completed');
  const store = await readStore(storePath('claude-code', fresh.env), 'claude-code');
  assert.equal(store.observations.length, 1);
  assert.equal(store.observations[0].attempt, result.attempt);
  assert.deepEqual(store.observations[0].block, printBlock());
  const attempt = store.attempts[VERSION].print[0];
  assert.equal(attempt.outcome, 'completed');
  assert.match(attempt.runDir, new RegExp(`/state/contract-runs/claude-code-${VERSION.replaceAll('.', '\\.')}-print-20261204T100000Z$`));
});

test('a harness that cannot start is tried once and never retried on an unestablished cause, its alarm logged every pass', async (t) => {
  // Break caught: an unexplained failure must not burn the second attempt, and its alarm must not go quiet.
  const dir = scratch(t), fixture = fixtureHost({ root: dir, behaviour: { args: ['fail', 'the harness exited 1 with no output', 'no'] } });
  const detect = () => [{ harness: 'codex', binary: '/usr/bin/true', version: '0.173.0' }], preflight = () => ({ ok: true });
  for (let pass = 1; pass <= 3; pass++) {
    fixture.clock.now = new Date(Date.parse('2026-12-04T10:00:00Z') + pass * 3600000);
    await watchPass(fixture.host, { detect, preflight });
    assert.deepEqual(fixture.launches.map((run) => run.mode), ['interactive', 'print'], `pass ${pass}: launched once per mode in all`);
    assert.equal(fixture.notices.filter((alarm) => alarm.kind === 'cannot-run').length, 2, `pass ${pass}: each mode's alarm shown once when raised`);
    for (const mode of ['interactive', 'print']) {
      assert.equal(fixture.logs.filter((line) => new RegExp(`cannot run: codex 0\\.173\\.0 ${mode}`).test(line)).length, pass, `pass ${pass}: the ${mode} cannot-run alarm is logged every pass`);
    }
  }
  const store = await readStore(storePath('codex', fixture.env), 'codex');
  for (const mode of ['interactive', 'print']) assert.deepEqual(store.attempts['0.173.0'][mode].map((a) => [a.outcome, a.established]), [['failed-to-run', false]]);
  assert.match(store.alarms.find((alarm) => alarm.mode === 'interactive').text, /cannot run: codex 0\.173\.0 interactive: failed-to-run: the harness exited 1 with no output\. Not retried automatically/);
});

test('an alarm is a desktop notice once when raised; later passes log it and send one summary a day while alarms stay active', async (t) => {
  // Break caught: an hourly pass must not re-send every active alarm as a notice (34 critical notices an hour were observed).
  const dir = scratch(t), fixture = fixtureHost({ root: dir, behaviour: { args: ['fail', 'the harness exited 1 with no output', 'no'] } });
  const detect = () => [{ harness: 'codex', binary: '/usr/bin/true', version: '0.173.0' }], preflight = () => ({ ok: true });
  const pass = async (hours) => { fixture.clock.now = new Date(Date.parse('2026-12-04T10:00:00Z') + hours * 3600000); await watchPass(fixture.host, { detect, preflight }); };
  const logged = () => fixture.logs.filter((line) => /cannot run: codex 0\.173\.0 interactive/.test(line)).length;
  await pass(0);
  assert.deepEqual(fixture.notices.map((notice) => [notice.kind, notice.mode]), [['cannot-run', 'interactive'], ['cannot-run', 'print']], 'each new alarm is shown once');
  for (const hours of [1, 2, 23]) await pass(hours);
  assert.equal(fixture.notices.length, 2, 'no notice while every active alarm was shown within the last day');
  assert.equal(logged(), 4, 'each pass still logs the alarm');
  await pass(24);
  assert.deepEqual(fixture.notices.map((notice) => notice.kind), ['cannot-run', 'cannot-run', 'summary'], 'a day on, one summary for both');
  assert.match(fixture.notices[2].text, /^2 relay contract alarms are still active: codex 0\.173\.0 interactive: 1 cannot-run; codex 0\.173\.0 print: 1 cannot-run\./);
  assert.match(fixture.notices[2].text, /contract\.mjs alarms/);
  await pass(25);
  assert.equal(fixture.notices.length, 3, 'not repeated within the day');
  await pass(48);
  assert.deepEqual(fixture.notices.map((notice) => notice.kind), ['cannot-run', 'cannot-run', 'summary', 'summary'], 'then daily');
});

test('a notice that was not delivered is not recorded: the next pass sends the summary', async (t) => {
  // Break caught (review F1): a failed notify-send must not silence a new alarm for a day.
  const dir = scratch(t), fixture = fixtureHost({ root: dir, behaviour: { args: ['fail', 'the harness exited 1 with no output', 'no'] } });
  const sent = fixture.host.notify;
  let delivered = false;
  fixture.host.notify = (notice) => (delivered ? sent(notice) : false);
  const detect = () => [{ harness: 'codex', binary: '/usr/bin/true', version: '0.173.0' }], preflight = () => ({ ok: true });
  await watchPass(fixture.host, { detect, preflight });
  let [alarm] = (await readStore(storePath('codex', fixture.env), 'codex')).alarms;
  assert.equal(alarm.lastNotified, undefined, 'the undelivered notice is not recorded');
  delivered = true;
  fixture.clock.now = new Date('2026-12-04T11:00:00Z');
  await watchPass(fixture.host, { detect, preflight });
  assert.deepEqual(fixture.notices.map((notice) => notice.kind), ['summary'], 'shown on the next pass');
  [alarm] = (await readStore(storePath('codex', fixture.env), 'codex')).alarms;
  assert.equal(alarm.lastNotified, '2026-12-04T11:00:00.000Z');
});

test('a harness whose version cannot be read is shown once, then logged', async (t) => {
  // Break caught (review F3): the version alarm must record its notice like every other new alarm.
  const dir = scratch(t), fixture = fixtureHost({ root: dir });
  const detect = () => [{ harness: 'codex', binary: '/usr/bin/true', version: null, error: 'no version' }], preflight = () => ({ ok: true });
  await watchPass(fixture.host, { detect, preflight });
  fixture.clock.now = new Date('2026-12-04T11:00:00Z');
  await watchPass(fixture.host, { detect, preflight });
  assert.deepEqual(fixture.notices.map((notice) => notice.id), ['cannot-run-codex-version'], 'one notice, not a summary on the next pass');
  assert.equal(fixture.logs.filter((line) => /its version cannot be read/.test(line)).length, 2);
});

test('alarms raised before notices were tracked are summarized in one notice, not one each', async (t) => {
  // Break caught: a host upgraded with many active alarms must not send them all again on its first pass.
  const dir = scratch(t), fixture = fixtureHost({ root: dir });
  const old = (version) => ({ id: `cannot-run-codex-${version}-interactive`, kind: 'cannot-run', harness: 'codex', version, mode: 'interactive', attempt: 'none',
    outcome: 'failed-to-run', cause: 'boom', retry: 'Not retried automatically.', raised: '2026-12-01T00:00:00.000Z', lastRaised: '2026-12-04T09:00:00.000Z',
    cleared: null, text: `relay contract probe cannot run: codex ${version} interactive: failed-to-run: boom.` });
  await updateStore(storePath('codex', fixture.env), 'codex', (store) => ({ ...store, alarms: [old('0.173.0'), old('0.174.0')] }));
  await watchPass(fixture.host, { detect: () => [], preflight: () => ({ ok: true }) });
  assert.deepEqual(fixture.notices.map((notice) => notice.kind), ['summary']);
  assert.match(fixture.notices[0].text, /^2 relay contract alarms are still active: codex 0\.173\.0 interactive: 1 cannot-run; codex 0\.174\.0 interactive: 1 cannot-run\./);
  const store = await readStore(storePath('codex', fixture.env), 'codex');
  assert.deepEqual(store.alarms.map((alarm) => alarm.lastNotified), ['2026-12-04T10:00:00.000Z', '2026-12-04T10:00:00.000Z'], 'the summary counts as their notice');
});

test('tmux missing: one refused attempt, an alarm logged every pass, one retry once it is back, never a third', async (t) => {
  // Break caught: an established cause is retried exactly once after it clears, and the cap holds after that.
  const dir = scratch(t), fixture = fixtureHost({ root: dir, behaviour: { args: ['crash'] } });
  const detect = () => [{ harness: 'codex', binary: '/usr/bin/true', version: '0.173.0' }];
  let tmux = false;
  // As the real preflight: only an interactive run needs tmux; the print mode's own attempt is not this test's.
  const preflight = ({ mode }) => (tmux || mode !== 'interactive' ? { ok: true } : { ok: false, cause: 'tmux is not on PATH', established: true });
  const pass = async (n) => { fixture.clock.now = new Date(Date.parse('2026-12-04T10:00:00Z') + n * 3600000); await watchPass(fixture.host, { detect, preflight }); };
  const attempts = async () => (await readStore(storePath('codex', fixture.env), 'codex')).attempts['0.173.0'].interactive;
  const launched = () => fixture.launches.filter((run) => run.mode === 'interactive').length;
  const shown = () => fixture.notices.filter((alarm) => alarm.kind === 'cannot-run' && alarm.mode === 'interactive');
  await pass(1); await pass(2);
  assert.equal(launched(), 0, 'the preflight refused; nothing launched');
  assert.deepEqual((await attempts()).map((a) => [a.outcome, a.cause, a.established]), [['failed-to-run', 'tmux is not on PATH', true]]);
  const cannotRun = () => fixture.logs.filter((line) => line.startsWith('relay contract probe cannot run: codex 0.173.0 interactive'));
  assert.equal(cannotRun().length, 2, 'logged on both passes');
  assert.equal(shown().length, 1, 'shown once when raised');
  assert.match(shown()[0].text, /waiting for: tmux is not on PATH/);
  tmux = true;
  await pass(3);
  assert.equal(launched(), 1, 'retried once the cause cleared');
  for (const n of [4, 5]) await pass(n);
  assert.equal(launched(), 1, 'never a third attempt');
  assert.equal((await attempts()).length, 2);
  assert.match(cannotRun().at(-1), /Attempts exhausted \(2 of 2\)/);
  assert.equal(cannotRun().length, 5, 'logged when raised and on every later pass, the retry pass included');
  assert.equal(shown().length, 1, 'still shown only once within the day');
});

test('a retry rechecks the recorded cause: a harness --version error still present launches nothing', async (t) => {
  // Break caught (review M2): an established cause the preflight does not look at must not be retried while it
  // still holds, using up the cap.
  const dir = scratch(t), binary = join(dir, 'codex');
  const broken = '#!/bin/sh\necho "config.toml: unknown field" >&2\nexit 1\n', fixed = '#!/bin/sh\necho "codex-cli 0.173.0"\n';
  writeFileSync(binary, broken, { mode: 0o755 });
  const cause = `${HARNESS_ERROR} at start: ${binary} --version exited 1: config.toml: unknown field`;
  const fixture = fixtureHost({ root: dir, behaviour: { args: ['fail', cause, 'yes'] } });
  const detect = () => [{ harness: 'codex', binary, version: '0.173.0' }];
  const preflight = ({ binary: bin, cause: recorded }) => (recorded !== null && harnessErrorHolds({ cause: recorded, binary: bin, path: '/usr/bin:/bin' })
    ? { ok: false, cause: `the recorded cause still holds: ${recorded}`, established: true } : { ok: true });
  const pass = async (n) => { fixture.clock.now = new Date(Date.parse('2026-12-04T10:00:00Z') + n * 3600000); await watchPass(fixture.host, { detect, preflight }); };
  await pass(1);
  assert.equal(fixture.launches.length, 2, 'one launch per mode');
  await pass(2);
  assert.equal(fixture.launches.length, 2, 'the --version error still holds: no second launch in either mode');
  const alarm = (await readStore(storePath('codex', fixture.env), 'codex')).alarms.find((entry) => entry.kind === 'cannot-run' && entry.mode === 'interactive');
  assert.match(alarm.text, /A retry runs once the cause clears \(waiting for: the recorded cause still holds: harness error at start/);
  writeFileSync(binary, fixed, { mode: 0o755 });
  await pass(3);
  assert.equal(fixture.launches.length, 4, 'each mode retried once --version reads again');
});

test('harnessErrorHolds reads --version again only for a recorded harness error', (t) => {
  const dir = scratch(t), binary = join(dir, 'claude');
  writeFileSync(binary, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  const path = '/usr/bin:/bin';
  assert.equal(harnessErrorHolds({ cause: `${HARNESS_ERROR} at the end: boom`, binary, path }), true);
  writeFileSync(binary, '#!/bin/sh\necho "2.1.336 (Claude Code)"\n', { mode: 0o755 });
  assert.equal(harnessErrorHolds({ cause: `${HARNESS_ERROR} at the end: boom`, binary, path }), false);
  assert.equal(harnessErrorHolds({ cause: 'tmux is not on PATH', binary, path }), false, 'other causes are the preflight\'s');
});

test('a harness missing from PATH raises a cannot-run alarm only when the host has evidence or cutovers for it', async (t) => {
  // Break caught (review M4): a wrong PATH must not leave carried cells admitting forever with no alarm.
  const dir = scratch(t), empty = join(dir, 'empty-bin');
  mkdirSync(empty);
  assert.deepEqual(detectHarnesses({ PATH: empty }), [
    { harness: 'claude-code', binary: null, version: null, error: `claude is not on PATH (${empty})` },
    { harness: 'codex', binary: null, version: null, error: `codex is not on PATH (${empty})` }], 'a missing harness is listed, not dropped');
  const missing = (harness, command) => ({ harness, binary: null, version: null, error: `${command} is not on PATH (${empty})` });
  const detect = () => [missing('claude-code', 'claude'), missing('codex', 'codex')], preflight = () => ({ ok: true });

  // The committed record is the same on every host, so it never makes a harness's absence matter.
  const shipped = { 'claude-code': { schema: 2, harness: 'claude-code', build: [], contract: [printBlock('2.1.335')] } };
  const quiet = fixtureHost({ root: join(dir, 'quiet'), committed: shipped });
  await watchPass(quiet.host, { detect, preflight });
  assert.deepEqual(quiet.notices, [], 'no observations, cutovers or wired settings on this host: skipped silently');
  assert.equal(existsSync(storePath('codex', quiet.env)), false, 'and no store is created');

  const wired = join(dir, 'claude-settings.json');
  writeFileSync(wired, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: "'/usr/bin/node' '/r/bin/relay.js' hook --harness claude-code --outer-ms 600000 Stop" }] }] } }));
  const used = fixtureHost({ root: join(dir, 'used'), committed: shipped, settings: [wired] });
  await recordCutovers(storePath('codex', used.env), 'codex', [{ target: join(dir, 'hooks.json'), artifact: join(dir, 'cutover.json'), recoveryCommand: 'rollback', at: '2026-12-01T00:00:00Z' }]);
  await watchPass(used.host, { detect, preflight });
  assert.deepEqual(used.notices.map((alarm) => [alarm.kind, alarm.harness]), [['cannot-run', 'claude-code'], ['cannot-run', 'codex']]);
  assert.match(used.notices[0].text, /cannot run: claude-code: claude is not on PATH .*declared settings file wiring relay hooks/);
  assert.match(used.notices[1].text, /cannot run: codex: codex is not on PATH .*recorded cutovers/);
  used.clock.now = new Date('2026-12-04T11:00:00Z');
  await watchPass(used.host, { detect, preflight });
  assert.equal(used.notices.length, 2, 'not shown again within the day');
  assert.equal(used.logs.filter((line) => /cannot run: (claude-code|codex): .* is not on PATH/.test(line)).length, 4, 'logged again on the next pass');
  await watchPass(used.host, { detect: () => [{ harness: 'codex', binary: '/usr/bin/true', version: null, error: 'no version' }, missing('claude-code', 'claude')], preflight });
  const codex = (await readStore(storePath('codex', used.env), 'codex')).alarms.find((alarm) => alarm.id === 'cannot-run-codex-missing');
  assert.match(codex.cleared.reason, /codex is on PATH again \(\/usr\/bin\/true\)/);
});

test('a completed version with a drift cell launches nothing more, re-raises its drift alarm, and names the cutover', async (t) => {
  // Break caught: a drift alarm must stay active and logged until cleared, point at the cutover's artifact and recovery command, and recovered must refuse while the route is wired.
  const dir = scratch(t), blockFile = join(dir, 'block.json'), settings = join(dir, 'settings.json');
  writeFileSync(blockFile, JSON.stringify(printBlock()));
  writeFileSync(settings, JSON.stringify({ model: 'opus', hooks: { StopFailure: [{ hooks: [{ type: 'command', command: relayHook('StopFailure') }] }] } }));
  const fixture = fixtureHost({ root: dir, behaviour: { args: ['block', blockFile] }, settings: [settings] });
  const recovery = "'/usr/bin/node' '/opt/relay/v0.7.0/bin/relay.js' rollback --artifact '/home/u/cutover-1.json'";
  await recordCutovers(storePath('claude-code', fixture.env), 'claude-code', [
    { target: settings, artifact: '/home/u/cutover-1.json', recoveryCommand: recovery, at: '2026-12-01T00:00:00Z' },
    { target: '/home/u/.claude/other.json', artifact: '/home/u/cutover-1.json', recoveryCommand: recovery, at: '2026-12-01T00:00:00Z' }]);
  const detect = () => [{ harness: 'claude-code', binary: '/usr/bin/true', version: VERSION }];
  await watchPass(fixture.host, { detect, preflight: ({ mode }) => (mode === 'print' ? { ok: true } : { ok: false, cause: 'tmux is not on PATH', established: true }) });
  assert.equal(fixture.launches.length, 1);
  const drift = fixture.notices.filter((alarm) => alarm.kind === 'drift');
  assert.deepEqual(drift.map((alarm) => `${alarm.event} ${alarm.role} ${alarm.check}`).sort(),
    ['StopFailure observer decode', 'StopFailure observer liveDelivery', 'StopFailure observer nativeReply', 'UserPromptSubmit guard liveDelivery',
      'UserPromptSubmit guard nativeReply', 'UserPromptSubmit notice liveDelivery', 'UserPromptSubmit notice nativeReply']);
  const failure = drift.find((alarm) => alarm.event === 'StopFailure' && alarm.check === 'liveDelivery');
  assert.match(failure.text, /route StopFailure \(observer\): liveDelivery drifted/);
  assert.match(failure.text, new RegExp(`${settings.replaceAll('/', '\\/')} wires StopFailure: roll back cutover /home/u/cutover-1\\.json`));
  assert.ok(failure.text.includes(recovery), 'the frozen recovery command');
  assert.ok(failure.text.includes(`restores ${settings}, /home/u/.claude/other.json`), 'the files a rollback restores');
  assert.match(failure.text, /An observer route cannot block the harness/);
  const ups = drift.find((alarm) => alarm.event === 'UserPromptSubmit' && alarm.role === 'notice' && alarm.check === 'liveDelivery');
  assert.match(ups.text, /No relay hook for UserPromptSubmit was found in /);
  assert.deepEqual(failure.files, [settings], 'the alarm records the file it named at raise time');
  assert.deepEqual(ups.files, []);

  const before = fixture.logs.length, shown = fixture.notices.length;
  fixture.clock.now = new Date('2026-12-04T11:00:00Z');
  await watchPass(fixture.host, { detect, preflight: () => ({ ok: false, cause: 'tmux is not on PATH', established: true }) });
  assert.equal(fixture.launches.length, 1, 'the completed mode launches nothing');
  assert.equal(fixture.notices.length, shown, 'no notice within the day');
  assert.ok(fixture.logs.slice(before).includes(failure.text), 'its drift alarm is re-raised in the log');
  const kept = (await readStore(storePath('claude-code', fixture.env), 'claude-code')).alarms.find((alarm) => alarm.id === ups.id);
  assert.equal(kept.cleared, null, 'an alarm that named no file at raise time is kept: finding no wiring is not recovery');
  assert.match(kept.text, /the scan found no wiring/);
  assert.ok(fixture.logs.slice(before).includes(kept.text));
  const unnamed = await recoverAlarm(fixture.host, { id: ups.id, detect });
  assert.equal(unnamed.recovered, false);
  assert.match(unnamed.reason, /named no settings file when it was raised: the scan found no wiring/);

  const refused = await recoverAlarm(fixture.host, { id: failure.id, detect });
  assert.equal(refused.recovered, false);
  assert.match(refused.reason, /still wires StopFailure/);
  writeFileSync(settings, JSON.stringify({ model: 'opus', hooks: { StopFailure: [{ hooks: [{ type: 'command', command: '/usr/bin/native-failure' }] }] } }));
  const cleared = await recoverAlarm(fixture.host, { id: failure.id, detect });
  assert.equal(cleared.recovered, true, cleared.reason);
  const alarm = (await readStore(storePath('claude-code', fixture.env), 'claude-code')).alarms.find((entry) => entry.id === failure.id);
  assert.match(alarm.cleared.reason, /no relay hook for StopFailure remains/);
});

test('recovered also clears a drift alarm once the installed version has the check observed', async (t) => {
  // Break caught: holding the harness at a version where the check is observed is the other way out of a drift alarm.
  const dir = scratch(t), blockFile = join(dir, 'block.json'), settings = join(dir, 'settings.json');
  writeFileSync(blockFile, JSON.stringify(printBlock()));
  writeFileSync(settings, JSON.stringify({ hooks: { StopFailure: [{ hooks: [{ type: 'command', command: relayHook('StopFailure') }] }] } }));
  const fixture = fixtureHost({ root: dir, behaviour: { args: ['block', blockFile] }, settings: [settings] });
  await runAttempt(fixture.host, { harness: 'claude-code', version: VERSION, mode: 'print', binary: '/usr/bin/true', by: 'watch', preflight: { ok: true } });
  const id = fixture.notices.find((alarm) => alarm.event === 'StopFailure' && alarm.check === 'decode').id;
  const older = printBlock('2.1.335', '2026-12-03T10:00:00.000Z');
  older.routes.find((route) => route.event === 'StopFailure').decode = { status: 'passed', at: '2026-12-03T10:00:00.000Z', evidence: ['decoded'] };
  await updateStore(storePath('claude-code', fixture.env), 'claude-code', (store) => ({ ...store, observations: [...store.observations, { attempt: 'older-attempt', at: '2026-12-03T10:00:00Z', block: older }] }));
  assert.equal((await recoverAlarm(fixture.host, { id, detect: () => [{ harness: 'claude-code', binary: '/usr/bin/true', version: VERSION }] })).recovered, false);
  const back = await recoverAlarm(fixture.host, { id, detect: () => [{ harness: 'claude-code', binary: '/usr/bin/true', version: '2.1.335' }] });
  assert.equal(back.recovered, true, back.reason);
  assert.match(back.reason, /2\.1\.335 has decode observed passed/);
});

test('a drift alarm in a second declared home holds until every declared home is unwired (two Claude homes)', async (t) => {
  // Break caught: rolling back the default home only must not clear an alarm while a second home, rendered
  // without a recorded cutover, still runs the drifted route.
  const dir = scratch(t), blockFile = join(dir, 'block.json'), home = join(dir, 'home.json'), work = join(dir, 'work.json');
  writeFileSync(blockFile, JSON.stringify(printBlock()));
  const wired = JSON.stringify({ hooks: { StopFailure: [{ hooks: [{ type: 'command', command: relayHook('StopFailure') }] }] } });
  writeFileSync(home, wired); writeFileSync(work, wired);
  const fixture = fixtureHost({ root: dir, behaviour: { args: ['block', blockFile] }, settings: [home, work] });
  await runAttempt(fixture.host, { harness: 'claude-code', version: VERSION, mode: 'print', binary: '/usr/bin/true', by: 'watch', preflight: { ok: true } });
  const alarm = fixture.notices.find((entry) => entry.event === 'StopFailure' && entry.check === 'decode');
  assert.deepEqual(alarm.files, [home, work]);
  assert.match(alarm.text, /work\.json wires StopFailure: no cutover is recorded for it; edit the relay hook command/);
  writeFileSync(home, JSON.stringify({ hooks: {} }));
  const detect = () => [{ harness: 'claude-code', binary: '/usr/bin/true', version: VERSION }];
  const held = await recoverAlarm(fixture.host, { id: alarm.id, detect });
  assert.equal(held.recovered, false);
  assert.match(held.reason, /work\.json still wires StopFailure/);
  writeFileSync(work, JSON.stringify({ hooks: {} }));
  const cleared = await recoverAlarm(fixture.host, { id: alarm.id, detect });
  assert.equal(cleared.recovered, true, cleared.reason);
});

test('recovered through the CLI reads every declared --settings file, not the default home', async (t) => {
  // Break caught (review I2): the drift was raised naming the default home only; the operator rolled that back,
  // but the work home, rendered by hq with no cutover, still wires the route.
  const dir = scratch(t), blockFile = join(dir, 'block.json'), home = join(dir, 'home.json'), work = join(dir, 'work.json'), bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(blockFile, JSON.stringify(printBlock()));
  const wired = JSON.stringify({ hooks: { StopFailure: [{ hooks: [{ type: 'command', command: relayHook('StopFailure') }] }] } });
  writeFileSync(home, wired); writeFileSync(work, wired);
  const fixture = fixtureHost({ root: dir, behaviour: { args: ['block', blockFile] }, settings: [home] });
  await runAttempt(fixture.host, { harness: 'claude-code', version: VERSION, mode: 'print', binary: '/usr/bin/true', by: 'watch', preflight: { ok: true } });
  const id = fixture.notices.find((entry) => entry.event === 'StopFailure' && entry.check === 'decode').id;
  writeFileSync(home, JSON.stringify({ hooks: {} }));
  // PATH holds no harness, so nothing is detected and no harness binary runs.
  const env = { PATH: bin, HOME: dir, RELAY_STATE_DIR: join(dir, 'state') };
  const cli = (...args) => spawnSync(process.execPath, [CONTRACT, ...args], { encoding: 'utf8', env, timeout: 30000 });
  const refused = cli('recovered', '--alarm', id, '--settings', home, '--settings', work);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stdout, /refused: .*work\.json still wires StopFailure/);
  for (const command of [['recovered', '--alarm', id], ['watch', '--manifest-set', 'set.json']]) {
    const usage = cli(...command);
    assert.equal(usage.status, 2, `${command[0]}: ${usage.stdout}`);
    assert.match(usage.stderr, /needs at least one --settings FILE/);
  }
  // The first --settings file is the Claude Code hook table the selection run plans over: a file that wires
  // only another harness's relay hooks is refused before anything runs.
  const codexHooks = join(dir, 'codex-hooks.json');
  writeFileSync(codexHooks, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: relayHook('Stop').replace('--harness claude-code', '--harness codex') }] }] } }));
  for (const command of [['watch', '--manifest-set', 'set.json'], ['run', '--harness', 'claude-code', '--mode', 'print', '--reason', 'order']]) {
    const misordered = cli(...command, '--settings', codexHooks, '--settings', home);
    assert.equal(misordered.status, 2, `${command[0]}: ${misordered.stdout}`);
    assert.match(misordered.stderr, /first --settings FILE .*codex-hooks\.json wires relay hooks for codex, not claude-code/);
  }
  writeFileSync(work, JSON.stringify({ hooks: {} }));
  const cleared = cli('recovered', '--alarm', id, '--settings', home, '--settings', work);
  assert.equal(cleared.status, 0, cleared.stdout + cleared.stderr);
  assert.match(cleared.stdout, /cleared: .*no relay hook for StopFailure remains/);
});

test('a file the alarm named stays in its recovery read after it leaves the declared list', async (t) => {
  // Break caught: dropping a still-wired home from --settings must not clear the alarm that named it.
  const dir = scratch(t), blockFile = join(dir, 'block.json'), home = join(dir, 'home.json'), other = join(dir, 'other.json');
  writeFileSync(blockFile, JSON.stringify(printBlock()));
  writeFileSync(home, JSON.stringify({ hooks: { StopFailure: [{ hooks: [{ type: 'command', command: relayHook('StopFailure') }] }] } }));
  writeFileSync(other, JSON.stringify({ hooks: {} }));
  const first = fixtureHost({ root: dir, behaviour: { args: ['block', blockFile] }, settings: [home] });
  await runAttempt(first.host, { harness: 'claude-code', version: VERSION, mode: 'print', binary: '/usr/bin/true', by: 'watch', preflight: { ok: true } });
  const id = first.notices.find((entry) => entry.event === 'StopFailure' && entry.check === 'decode').id;
  const later = fixtureHost({ root: dir, settings: [other] });
  const check = await recoverAlarm(later.host, { id, detect: () => [] });
  assert.equal(check.recovered, false);
  assert.match(check.reason, /home\.json still wires StopFailure/);
});

test('an alarm that named no file at raise time still clears once the installed version has the check observed', async (t) => {
  const dir = scratch(t), blockFile = join(dir, 'block.json');
  writeFileSync(blockFile, JSON.stringify(printBlock()));
  const fixture = fixtureHost({ root: dir, behaviour: { args: ['block', blockFile] }, settings: [join(dir, 'absent.json')] });
  await runAttempt(fixture.host, { harness: 'claude-code', version: VERSION, mode: 'print', binary: '/usr/bin/true', by: 'watch', preflight: { ok: true } });
  const id = fixture.notices.find((alarm) => alarm.event === 'StopFailure' && alarm.check === 'decode').id;
  const older = printBlock('2.1.335', '2026-12-03T10:00:00.000Z');
  older.routes.find((route) => route.event === 'StopFailure').decode = { status: 'passed', at: '2026-12-03T10:00:00.000Z', evidence: ['decoded'] };
  await updateStore(storePath('claude-code', fixture.env), 'claude-code', (store) => ({ ...store, observations: [...store.observations, { attempt: 'older-attempt', at: '2026-12-03T10:00:00Z', block: older }] }));
  const back = await recoverAlarm(fixture.host, { id, detect: () => [{ harness: 'claude-code', binary: '/usr/bin/true', version: '2.1.335' }] });
  assert.equal(back.recovered, true, back.reason);
});

test('the wiring scan matches the route key only on hook commands of the alarm\'s harness', () => {
  const hooks = { Stop: [{ hooks: [{ type: 'command', command: relayHook('Stop') }] }] };
  assert.equal(wiresRoute(hooks, 'Stop', 'claude-code'), true);
  assert.equal(wiresRoute(hooks, 'Stop', 'codex'), false, 'a Claude Code hook never shows a Codex route wired');
});

test('the wiring scan and the drift text read a route key by the alarm harness\'s own matcher table', () => {
  // Break caught: both read every harness's route key against Claude Code's matcher fields.
  assert.throws(() => wiresRoute({}, 'Notification:idle_prompt', 'codex'), /Notification has no known matcher field/);
  assert.throws(() => wiresRoute({}, 'SessionStart:startup', 'agy', 'agy'), /SessionStart has no known matcher field/);
  assert.equal(wiresRoute({}, 'SessionStart:startup', 'codex'), false);
  const alarm = (harness, event) => ({ id: 'x', kind: 'drift', harness, version: '1.0.0', mode: 'interactive', raised: '', lastRaised: '', cleared: null, attempt: 'a', event, role: 'observer', check: 'decode', text: '' });
  assert.throws(() => driftText(alarm('codex', 'Notification:idle_prompt'), [], []), /Notification has no known matcher field/);
  assert.match(driftText(alarm('codex', 'SessionStart:startup'), [{ file: '/h.json', wired: true }], []), /out of hooks\.SessionStart by hand/);
});

test('a run past its deadline is killed with its process group and recorded as deadline', async (t) => {
  // Break caught: a hung harness must not outlive the run's limit, nor leave a grandchild behind.
  const dir = scratch(t), fixture = fixtureHost({ root: dir, behaviour: { args: ['hang'] }, deadlineMs: 1500 });
  const result = await runAttempt(fixture.host, { harness: 'codex', version: '0.173.0', mode: 'interactive', binary: '/usr/bin/true', by: 'watch', preflight: { ok: true } });
  assert.equal(result.outcome, 'deadline');
  const attempt = (await readStore(storePath('codex', fixture.env), 'codex')).attempts['0.173.0'].interactive[0];
  assert.match(attempt.cause, /passed its 0\.025-minute deadline and its process group was killed/);
  assert.equal(attempt.established, false);
  const grandchild = Number(readFileSync(join(attempt.runDir, 'grandchild.pid'), 'utf8'));
  const state = existsSync(`/proc/${grandchild}/stat`) ? readFileSync(`/proc/${grandchild}/stat`, 'utf8').replace(/^.*\) /s, '')[0] : 'gone';
  assert.ok(['gone', 'Z'].includes(state), `the grandchild in the run's process group is gone, not ${state}`);
});

test('a pass killed after it reserves and launches leaves an interrupted attempt that counts and is not relaunched', async (t) => {
  // Break caught: a crash between launch and record must still use up the attempt and raise the cannot-run alarm.
  const dir = scratch(t);
  const killed = spawnSync(process.execPath, [join(root, 'tests/fixtures/contract-watch-pass.mjs'), dir, '0.173.0'], { encoding: 'utf8', timeout: 30000,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir } });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  const fixture = fixtureHost({ root: dir, behaviour: { args: ['crash'] } });
  const before = await readStore(storePath('codex', fixture.env), 'codex');
  assert.equal(before.attempts['0.173.0'].interactive[0].outcome, 'running', 'the reservation was on disk before the launch');
  const detect = () => [{ harness: 'codex', binary: '/usr/bin/true', version: '0.173.0' }];
  for (const n of [1, 2]) {
    fixture.clock.now = new Date(Date.parse('2026-12-04T10:00:00Z') + n * 3600000);
    await watchPass(fixture.host, { detect, preflight: () => ({ ok: true }) });
  }
  assert.equal(fixture.launches.filter((run) => run.mode === 'interactive').length, 0, 'not relaunched');
  const attempts = (await readStore(storePath('codex', fixture.env), 'codex')).attempts['0.173.0'].interactive;
  assert.deepEqual(attempts.map((a) => [a.outcome, a.established]), [['interrupted', false]]);
  assert.match(attempts[0].cause, /the process that reserved it \(pid \d+\) is gone/);
  const shown = fixture.notices.filter((alarm) => alarm.kind === 'cannot-run' && alarm.mode === 'interactive');
  assert.equal(shown.length, 1, 'shown once when raised');
  assert.equal(fixture.logs.filter((line) => /cannot run: codex 0\.173\.0 interactive: interrupted/.test(line)).length, 2, 'raised, then logged again');
  assert.match(shown[0].text, /interrupted/);
});

test('a running attempt whose pid now belongs to another process (a different start time) is interrupted', async (t) => {
  // Break caught (review M1): a reused pid must not keep an attempt running forever with no alarm.
  const dir = scratch(t), real = createProcessOps(), handle = real.handleOf(process.pid);
  const file = storePath('codex', { HOME: dir, RELAY_STATE_DIR: join(dir, 'state') });
  const running = { id: '0.173.0-interactive-20261204T090000Z-abcdef', started: '2026-12-04T09:00:00.000Z', ended: null, outcome: 'running', cause: null,
    established: false, process: handle, by: 'watch', runDir: join(dir, 'state/contract-runs/codex-0.173.0-interactive-20261204T090000Z') };
  await updateStore(file, 'codex', (store) => ({ ...store, attempts: { '0.173.0': { interactive: [running] } } }));
  const detect = () => [{ harness: 'codex', binary: '/usr/bin/true', version: '0.173.0' }], preflight = () => ({ ok: true });
  const same = fixtureHost({ root: dir });
  await watchPass(same.host, { detect, preflight });
  assert.equal((await readStore(file, 'codex')).attempts['0.173.0'].interactive[0].outcome, 'running', 'the same process (same start time) is still running');
  // The process view reports this pid alive with another start time: the pid was reused.
  const restarted = (text) => { const [head, tail] = [text.slice(0, text.lastIndexOf(') ') + 2), text.slice(text.lastIndexOf(') ') + 2).split(' ')];
    tail[19] = String(Number(tail[19]) + 1); return head + tail.join(' '); };
  const view = createProcessOps({ readText: (path) => (path === `/proc/${process.pid}/stat` ? restarted(readFileSync(path, 'utf8')) : readFileSync(path, 'utf8')) });
  const reused = fixtureHost({ root: dir, processOps: view });
  await watchPass(reused.host, { detect, preflight });
  const attempt = (await readStore(file, 'codex')).attempts['0.173.0'].interactive[0];
  assert.equal(attempt.outcome, 'interrupted');
  assert.match(attempt.cause, new RegExp(`pid ${process.pid} now belongs to another process: its start time differs from the reservation's`));
  assert.equal(reused.launches.length, 0, 'an interrupted attempt is not relaunched');
  assert.ok(reused.notices.some((alarm) => alarm.kind === 'cannot-run'), 'and it raises the cannot-run alarm');
});

test('a manual run beyond the cap is refused without a reset, and a reset records its authority', async (t) => {
  // Break caught: --reset-attempts exceeds the standing grant, so it needs fresh authority recorded in the store.
  const dir = scratch(t), fixture = fixtureHost({ root: dir, behaviour: { args: ['fail', 'the harness exited 1', 'no'] } });
  const run = (extra = {}) => runAttempt(fixture.host, { harness: 'codex', version: '0.173.0', mode: 'interactive', binary: '/usr/bin/true', by: 'manual: verify the fix', preflight: { ok: true }, ...extra });
  assert.equal((await run()).outcome, 'failed-to-run');
  const refused = await run();
  assert.equal(refused.attempt, null);
  assert.match(refused.reason, /without an established cause, so it is not retried/);
  assert.equal(fixture.launches.length, 1);
  const reset = await run({ reset: { authority: 'the user, 2026-12-04, relay-81fdf1 session' } });
  assert.equal(reset.outcome, 'failed-to-run');
  assert.equal(fixture.launches.length, 2);
  const store = await readStore(storePath('codex', fixture.env), 'codex');
  assert.deepEqual(store.resets.map(({ version, mode, authority, by, attempts }) => ({ version, mode, authority, by, attempts })),
    [{ version: '0.173.0', mode: 'interactive', authority: 'the user, 2026-12-04, relay-81fdf1 session', by: 'manual: verify the fix', attempts: [store.attempts['0.173.0'].interactive[0].id] }]);
  await assert.rejects(updateStore(storePath('codex', fixture.env), 'codex', (value) => ({ ...value, resets: [] })), { code: 'INVALID_STORE', message: /append-only/ });

  const usage = spawnSync(process.execPath, [CONTRACT, 'run', '--harness', 'codex', '--mode', 'interactive', '--reason', 'x', '--settings', join(dir, 'hooks.json'), '--reset-attempts'],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, RELAY_STATE_DIR: join(dir, 'state') } });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /--reset-attempts needs --authority/);
  // Break caught by the first live run: a plain manual run, with neither flag, was refused as a reset without authority.
  const plain = spawnSync(process.execPath, [CONTRACT, 'run', '--harness', 'codex', '--mode', 'interactive', '--reason', 'x', '--settings', join(dir, 'hooks.json')],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, RELAY_STATE_DIR: join(dir, 'state') } });
  assert.doesNotMatch(plain.stderr, /--reset-attempts/);
});

test('an overlapping pass skips while another holds the watch lock', async (t) => {
  // Break caught: two timer passes at once could each reserve and launch.
  const dir = scratch(t), fixture = fixtureHost({ root: dir, behaviour: { args: ['hang'] }, deadlineMs: 2000 });
  const detect = () => [{ harness: 'codex', binary: '/usr/bin/true', version: '0.173.0' }], preflight = () => ({ ok: true });
  const first = watchPass(fixture.host, { detect, preflight });
  while (!fixture.launches.length) await new Promise((done) => setTimeout(done, 20));
  const second = await watchPass(fixture.host, { detect, preflight });
  assert.match(second.skipped, /holds the watch lock/);
  assert.equal(fixture.launches.length, 1, 'the skipped pass launched nothing');
  assert.equal((await first).skipped, null);
  assert.deepEqual(fixture.launches.map((run) => run.mode), ['interactive', 'print'], 'the first pass launched each mode once');
});

test('run directories past 14 days are pruned by their stamp; others stay', (t) => {
  const dir = scratch(t);
  for (const name of ['claude-code-2.1.336-print-20261119T095959Z', 'claude-code-2.1.336-print-20261120T100001Z', 'notes']) mkdirSync(join(dir, name));
  assert.deepEqual(pruneRuns(dir, new Date('2026-12-04T10:00:00Z')), ['claude-code-2.1.336-print-20261119T095959Z']);
  assert.deepEqual(readdirSync(dir).sort(), ['claude-code-2.1.336-print-20261120T100001Z', 'notes']);
});

test('the wiring scan finds relay hooks by route key and never reads a run file reader as a survivor', (t) => {
  const hooks = { Notification: [{ matcher: 'idle_prompt', hooks: [{ type: 'command', command: relayHook('Notification:idle_prompt') }] }],
    PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: "'/usr/bin/node' '/opt/relay/bin/relay.js' ask --harness claude-code --handback PreToolUse" }] }] };
  assert.equal(wiresRoute(hooks, 'Notification:idle_prompt', 'claude-code'), true);
  assert.equal(wiresRoute(hooks, 'Notification:permission_prompt', 'claude-code'), false);
  assert.equal(wiresRoute(hooks, 'PreToolUse', 'claude-code'), false, 'the ask hook is not a dispatch binding');
  const dir = scratch(t);
  assert.deepEqual(survivorsOf({ runDir: dir, pgid: null }), []);
});

test('the desktop notice is sent only when a session bus is available', () => {
  const calls = [];
  const run = (...args) => { calls.push(args); return { status: 0 }; };
  const alarm = { kind: 'drift', text: 'relay contract drift' };
  assert.equal(desktopNotifier({ PATH: '/usr/bin', HOME: '/home/u' }, run)(alarm), false);
  assert.equal(calls.length, 0);
  assert.equal(desktopNotifier({ PATH: '/usr/bin', HOME: '/home/u', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus' }, run)(alarm), true);
  assert.equal(calls[0][0], 'notify-send');
  assert.deepEqual(Object.keys(calls[0][2].env).sort(), ['DBUS_SESSION_BUS_ADDRESS', 'HOME', 'PATH']);
});

test('the routes a run observes are the bindings with the roles the delivery probe exercises', () => {
  const routes = routesFor('claude-code', claude, bindingsFor('claude-code')).map(({ event, role }) => `${event}/${role}`);
  assert.deepEqual(routes, ['SessionStart/notice', 'SessionStart/observer', 'UserPromptSubmit/guard', 'UserPromptSubmit/notice', 'UserPromptSubmit/observer',
    'PreToolUse/guard', 'PreToolUse/observer', 'Notification:idle_prompt/observer', 'Notification:permission_prompt/observer', 'Stop/guard', 'Stop/observer',
    'StopFailure/observer', 'SessionEnd/observer']);
  assert.equal(existsSync(join(root, 'scripts/hook-qualification/systemd/relay-contract-watch.timer')), true);
});

test('decode drifts only on a case the benchmark timed; a shown case it never timed is unknown', () => {
  // Break caught by the first live run: PreToolUse's AskUserQuestion payload was compared with the timed
  // Bash input and recorded as drift, though no benchmark branch ever timed that case.
  const absent = 'PreToolUse-2.json: decoded.private.toolInput.questions: absent from the timed input';
  const run = (cases) => decodeFinding('probe', { versionOk: true, modeOk: true, cases }, 'PreToolUse', []);
  const untimed = run([{ case: 'other', ok: true, problems: [], timed: true }, { case: 'AskUserQuestion', ok: false, problems: [absent], timed: false }]);
  assert.equal(untimed.status, 'unknown');
  assert.match(untimed.evidence[0], /AskUserQuestion: not timed by the benchmark/);
  assert.equal(run([{ case: 'other', ok: false, problems: [absent], timed: true }]).status, 'drift', 'a timed case that lacks a field still drifts');
  assert.equal(run([{ case: 'other', ok: true, problems: [], timed: true }]).status, 'passed');
});

test('selectHarnessSettings picks the Codex hooks table from a mixed --settings list without displacing Claude Code', (t) => {
  const dir = scratch(t);
  const claudeFile = join(dir, 'claude.json'), codexFile = join(dir, 'codex.json'), nativeCodex = join(dir, 'native-codex.json');
  writeFileSync(claudeFile, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: relayHook('Stop') }] }] } }));
  writeFileSync(codexFile, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: relayHook('Stop').replace('--harness claude-code', '--harness codex') }] }] } }));
  writeFileSync(nativeCodex, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/turn-pause' }] }] } }));
  assert.equal(selectHarnessSettings('claude-code', [claudeFile, codexFile]), claudeFile);
  assert.equal(selectHarnessSettings('codex', [claudeFile, codexFile]), codexFile);
  assert.equal(selectHarnessSettings('codex', [claudeFile, nativeCodex]), nativeCodex);
  assert.equal(selectHarnessSettings('codex', [claudeFile]), null, 'a Claude-only settings list supplies no Codex hooks table');
});

test('harnessSelection wires Codex installer bindings into passed, drift and unknown selection cells while keeping decode tied to its own manifests', async (t) => {
  // Break caught: Codex contract runs must produce exact-version selection cells (passed on matching cases,
  // drift on an unexpected handler, unknown on an unshown case) and leave decode unknown without Codex manifests.
  const workload = join(root, 'scripts/hook-qualification/workload.json');
  const bindings = bindingsFor('codex');
  const runCodexFixture = async (name, { fireEvents = null, ignoreMatchers = false, manifestSets = [] } = {}) => {
    const dir = join(scratch(t), name), hostHooks = join(dir, 'hooks.json'), runDir = join(dir, 'run');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(hostHooks, JSON.stringify({ hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', timeout: 5, command: '/usr/local/bin/codex-bash-only' }] }],
    } }));
    const findings = await harnessSelection({
      harness: 'codex', runDir, mode: 'interactive', version: '0.174.0', binary: '/usr/bin/codex', label: `codex-fixture-${name}`,
      bindings, settings: hostHooks, manifestSets, workload, checkout: root,
      run: async ({ settings, output, side, mode, harness }) => {
        const prepared = prepareSelection({ settings, output, side, harness });
        writeFileSync(join(prepared.runDir, 'probe.json'), JSON.stringify({ harness: 'codex', side, sleep: 0, mode, program: 'routes' }));
        writeFileSync(join(prepared.runDir, 'codex-version.txt'), 'codex-cli 0.174.0\n');
        const cwd = join(prepared.runDir, 'work');
        const common = { session_id: 'codex-thread-1', transcript_path: '/home/u/.codex/sessions/rollout.jsonl', cwd };
        const payloads = {
          SessionStart: { ...common, hook_event_name: 'SessionStart', source: 'startup', model: 'mock-model' },
          UserPromptSubmit: { ...common, hook_event_name: 'UserPromptSubmit', prompt: 'selection routes: run the command' },
          Bash: { ...common, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_1', tool_input: { command: 'touch selection-probe-routes.txt' } },
          PermissionRequest: { ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'touch selection-probe-routes.txt' } },
          Stop: { ...common, hook_event_name: 'Stop', stop_hook_active: false },
          spawn_agent: { ...common, hook_event_name: 'PreToolUse', tool_name: 'spawn_agent', tool_use_id: 'call_2', tool_input: { message: 'CHILD-TASK' } },
          SubagentStart: { ...common, hook_event_name: 'SubagentStart', agent_id: 'worker-1', agent_type: 'default' },
          SubagentStop: { ...common, hook_event_name: 'SubagentStop', agent_id: 'worker-1', agent_type: 'default', stop_hook_active: false },
          SessionEnd: { session_id: 'codex-thread-1', cwd, hook_event_name: 'SessionEnd' },
        };
        for (const key of fireEvents ?? Object.keys(payloads)) {
          fireHooks(join(prepared.runDir, 'home/.codex/hooks.json'), payloads[key], { ignoreMatchers });
        }
        return prepared;
      },
    });
    const probes = {
      delivery: { passed: true, findings: { SessionStartContext: { size: 10000, outcome: 'intact' }, UserPromptSubmitContext: { size: 10000, outcome: 'intact' }, PreToolUseContext: { size: 10000, outcome: 'intact' },
        observed: { seen: Object.values(codex.KINDS), missing: [] } }, checks: [...ok, check('context SessionStart', 'passed'), check('context UserPromptSubmit', 'passed'), check('context PreToolUse', 'passed'),
        check('prompt blocked', 'passed'), check('tool allowed', 'passed'), check('tool denied', 'passed'), check('observers', 'passed')] },
      'stop-retry': { passed: true, findings: {}, checks: [...ok, check('retry Stop', 'passed'), check('retry SubagentStop', 'passed'), check('model requests', 'passed')] },
      'outer-timeout': { error: 'skipped in fixture' },
      'outer-kill': { error: 'skipped in fixture' },
    };
    return contractBlock({ harness: 'codex', version: '0.174.0', mode: 'interactive', platform: process.platform, relayCommit: 'c'.repeat(40),
      at: '2026-12-05T10:00:00.000Z', note: 'codex selection fixture', routes: routesFor('codex', codex, bindings),
      label: `codex-fixture-${name}`, probes, selection: findings.selection, decode: findings.decode, notApplicable: () => null });
  };

  const passed = await runCodexFixture('passed');
  for (const route of passed.routes) {
    assert.equal(route.selection.status, 'passed', `${route.event}/${route.role}: ${route.selection.evidence.join('; ')}`);
    assert.equal(route.decode.status, 'unknown', 'without Codex timed manifests, decode stays unknown');
    assert.match(route.decode.evidence[0], /no timed input for /);
  }
  assert.deepEqual(passed.routes.find((route) => route.event === 'PreToolUse' && route.role === 'guard').cases, ['Bash', 'other']);
  assert.deepEqual(passed.routes.find((route) => route.event === 'SessionEnd').cases, ['all']);

  const drifted = await runCodexFixture('drifted', { ignoreMatchers: true });
  assert.equal(cell(drifted, 'PreToolUse', 'guard', 'selection').status, 'drift');
  assert.equal(cell(drifted, 'Stop', 'guard', 'selection').status, 'passed');

  const unshown = await runCodexFixture('unshown', { fireEvents: ['SessionStart', 'UserPromptSubmit', 'Bash', 'PermissionRequest', 'Stop', 'SessionEnd'] });
  assert.equal(cell(unshown, 'PreToolUse', 'guard', 'selection').status, 'unknown');
  assert.deepEqual(unshown.routes.find((route) => route.event === 'PreToolUse' && route.role === 'guard').cases, ['Bash']);
  assert.equal(cell(unshown, 'SubagentStop', 'guard', 'selection').status, 'unknown');
  assert.equal(cell(unshown, 'Stop', 'guard', 'selection').status, 'passed');

  const manifestDir = join(scratch(t), 'codex-manifest');
  mkdirSync(join(manifestDir, 'fixture', 'cwd'), { recursive: true });
  const manifestFile = join(manifestDir, 'codex-stop.json');
  writeFileSync(manifestFile, JSON.stringify({ schema: 1, host: 'host-a', manifests: [{
    harness: 'codex', event: 'Stop', fixture: 'fixture',
    payload: { session_id: 'codex-thread-1', hook_event_name: 'Stop', stop_hook_active: false },
  }] }));
  const withManifest = await runCodexFixture('with-manifest', { manifestSets: [manifestFile] });
  assert.equal(cell(withManifest, 'Stop', 'guard', 'decode').status, 'passed');
  assert.equal(cell(withManifest, 'PreToolUse', 'guard', 'decode').status, 'unknown', 'routes without a Codex manifest remain unknown');

  // Each case is compared with the timed input that names it, whichever of the sets holds it; the first for a case wins.
  const toolSet = (name, manifests) => { const file = join(manifestDir, name); writeFileSync(file, JSON.stringify({ schema: 1, host: 'host-a', manifests })); return file; };
  const tool = (tool_name, tool_input, over = {}) => ({ harness: 'codex', event: 'PreToolUse', fixture: 'fixture', payload: { session_id: 'codex-thread-1', hook_event_name: 'PreToolUse', tool_name, tool_use_id: 'call_1', tool_input }, ...over });
  const bash = toolSet('bash.json', [tool('Bash', { command: 'ls' }, { case: 'Bash' })]);
  const partial = await runCodexFixture('bash-only', { manifestSets: [bash] });
  assert.equal(cell(partial, 'PreToolUse', 'guard', 'decode').status, 'unknown', 'a case no manifest times is unknown, never drift');
  const other = toolSet('other.json', [tool('Bash', { unlike: 1 }, { case: 'Bash' }), tool('spawn_agent', { message: 'x' })]);
  const covered = await runCodexFixture('both-cases', { manifestSets: [bash, other] });
  assert.equal(cell(covered, 'PreToolUse', 'guard', 'decode').status, 'passed', cell(covered, 'PreToolUse', 'guard', 'decode').evidence.join('; '));

  const cliDir = scratch(t), claudeOnly = join(cliDir, 'claude.json');
  writeFileSync(claudeOnly, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: relayHook('Stop') }] }] } }));
  const wrongSettings = spawnSync(process.execPath, [CONTRACT, 'run', '--harness', 'codex', '--mode', 'interactive', '--reason', 'x', '--settings', claudeOnly],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cliDir, RELAY_STATE_DIR: join(cliDir, 'state') } });
  assert.equal(wrongSettings.status, 2);
  assert.match(wrongSettings.stderr, /codex hooks file.*wires relay hooks for claude-code, not codex/i);
});

test('a watch pass probes Codex in interactive and print mode, and the preflight asks for tmux only in interactive', async (t) => {
  // Break caught: hq admits a Codex binding per session mode it serves; with no print block every Codex route
  // failed admission in non-interactive sessions, so the watch must reserve and run the print mode too.
  const dir = scratch(t), fixture = fixtureHost({ root: dir, behaviour: { args: ['crash'] } });
  const detect = () => [{ harness: 'codex', binary: '/usr/bin/true', version: '0.177.3' }], preflight = () => ({ ok: true });
  await watchPass(fixture.host, { detect, preflight });
  assert.deepEqual(fixture.launches.map((run) => [run.harness, run.mode]), [['codex', 'interactive'], ['codex', 'print']]);
  const { PROBED, preflight: real } = await import('../../../scripts/hook-qualification/contract/host.mjs');
  assert.deepEqual(PROBED.codex.modes, ['interactive', 'print']);
  const missing = join(dir, 'no-tmux');
  mkdirSync(missing);
  const refused = real({ harness: 'codex', mode: 'interactive', binary: '/usr/bin/true', path: missing, checkout: root, wrapped: false, cause: null });
  assert.deepEqual(refused, { ok: false, cause: 'tmux is not on PATH', established: true });
  const print = real({ harness: 'codex', mode: 'print', binary: '/nonexistent/codex', path: missing, checkout: root, wrapped: false, cause: null });
  assert.equal(print.cause, 'the codex binary /nonexistent/codex is not executable', 'print mode goes past the tmux check');
});

// agy in the manual contract run (Task 7): a run-only harness whose binary identity is pinned. Fake binaries are
// ELF-headed files the kernel cannot execute; tests "run" one only through tests/fixtures/marker-binary.mjs, which
// appends to that binary's marker file, so an absent marker file shows the binary never ran.
const { createHash } = await import('node:crypto');
const { realpathSync } = await import('node:fs');
const { pathToFileURL } = await import('node:url');
const agy = await import('../../../scripts/hook-qualification/probes/agy.mjs');
const { AGY_BINDINGS } = await import('../../../scripts/hook-qualification/hook-settings.mjs');
const { declaredSettings, main } = await import('../../../scripts/hook-qualification/contract/command.mjs');
const { IdentityMismatch, probeMain, probeRun } = await import('../../../scripts/hook-qualification/contract/probe.mjs');
const { wiringOf } = await import('../../../scripts/hook-qualification/contract/alarms.mjs');
const { parseQualification } = await import('../../../src/install/qualification.js');
const { fakeBinary } = await import('../../fixtures/marker-binary.mjs');
const { driveAgyRun, hqAgyFile } = await import('../../fixtures/agy-selection.mjs');
const { planHooks } = await import(pathToFileURL(join(root, 'src/install/hooks.js')).href);

const AGY_VERSION = '1.6.1';
const MARKER_BINARY = join(root, 'tests/fixtures/marker-binary.mjs');
const TEMPLATES = join(root, 'scripts/hook-qualification/agy-route-templates.json');
const WORKLOAD = join(root, 'scripts/hook-qualification/workload.json');
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
/** Runs a fake binary through marker-binary.mjs, with an environment built key by key. */
const runFake = (binary, args) => spawnSync(process.execPath, [MARKER_BINARY, binary, ...args], { encoding: 'utf8',
  env: { PATH: '/usr/bin:/bin', HOME: dirname(binary), LANG: 'C.UTF-8', GEMINI_API_KEY: 'fake-test-key' } });
/** readVersion for a fake binary, with its parser: it runs the binary, so its marker records the read. */
const fakeVersion = (binary) => {
  const result = runFake(binary, ['--version']), version = versionIn(result.stdout ?? '');
  return result.status === 0 && version ? { version } : { error: `${result.stdout}${result.stderr}` };
};
const runs = (marker) => (existsSync(marker) ? readFileSync(marker, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
const identityOf = (binary, version = AGY_VERSION) => ({ path: realpathSync(binary), sha256: sha(binary), version });
const writeJson = (file, value) => { writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`); return file; };
/** hq's launcher shape: `agy` on PATH, a shell script that would exec the real binary. Its runs append to `marker`. */
function launcher(dir, marker) {
  const bin = join(dir, 'launcher-bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'agy'), `#!/bin/sh\necho "$@" >> '${marker}'\nexec "\${AGY_BIN:-$HOME/.local/share/agy/agy}" "$@"\n`, { mode: 0o755 });
  return bin;
}
/** An agy hooks file with hq's Stop relay line removed (the route cut over to the bridge). */
const unwiredStop = () => { const file = hqAgyFile(); file.hq.Stop = file.hq.Stop.filter((entry) => !entry.command.includes('relay.js')); return file; };

/** Probe verdicts of one agy run; `stopGuard` is the stop-retry check's status. */
function agyProbes({ stopGuard = 'passed' } = {}) {
  const outer = { passed: true, findings: { outerFailure: outerFindings({ SessionStart: {}, Stop: {} }) }, checks: [...ok] };
  return {
    delivery: { passed: true, findings: { SessionStartContext: { size: 10000, outcome: 'intact' }, observed: { seen: Object.values(agy.KINDS), missing: [] } },
      checks: [...ok, check('context SessionStart', 'passed'), check('observers', 'passed'), check('stop allowed', 'passed')] },
    'stop-retry': { passed: stopGuard === 'passed', findings: {}, checks: [...ok, check('retry Stop', stopGuard)] },
    'outer-timeout': outer, 'outer-kill': outer,
  };
}
/** The contract block one agy run writes from those verdicts. */
const agyBlock = ({ stopGuard = 'passed', at = '2026-12-21T10:05:00.000Z' } = {}) => contractBlock({ harness: 'agy', version: AGY_VERSION, mode: 'interactive',
  platform: process.platform, relayCommit: 'c'.repeat(40), at, note: 'agy fixture run', routes: routesFor('agy', agy, AGY_BINDINGS), label: 'agy fixture',
  probes: agyProbes({ stopGuard }), selection: (event) => ({ finding: { status: 'passed', evidence: [`${event} PASS`] }, cases: ['all'] }),
  decode: (event) => ({ status: 'passed', evidence: [`${event} decoded`] }), notApplicable: (event) => absentIn('agy', 'interactive', event) });

test('an agy block has exactly SessionStart (notice, observer) and Stop (guard, observer), its retryFlag cells not-applicable, and validates', () => {
  // Break caught: agy routes taken from anything but its contract bindings and the delivery probe's roles, or a
  // retryFlag cell agy has no retry flag for.
  assert.deepEqual(routesFor('agy', agy, AGY_BINDINGS).map(({ event, role }) => `${event}/${role}`), ['SessionStart/notice', 'SessionStart/observer', 'Stop/guard', 'Stop/observer']);
  const block = agyBlock();
  for (const route of block.routes) assert.equal(route.retryFlag.status, 'not-applicable', `${route.event}/${route.role}`);
  assert.equal(cell(block, 'Stop', 'guard', 'liveDelivery').status, 'passed', 'stop-retry fills the Stop guard');
  const record = parseQualification(JSON.stringify({ schema: 2, harness: 'agy', build: [], contract: [block] }));
  assert.equal(record.contract.length, 1);
});

test('wiring reads an agy hooks file through agy-hooks.mjs, and only for agy', (t) => {
  const dir = scratch(t), live = writeJson(join(dir, 'agy-hooks.json'), hqAgyFile());
  const claude = writeJson(join(dir, 'claude.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: relayHook('Stop') }] }] } });
  // Read for agy, every file is an agy= file and goes through agyGroup: a Claude Code file declared agy= is refused, so
  // it may wire the route; declared untyped, it never reaches an agy read (wiringFiles).
  assert.deepEqual(wiringOf('agy', 'Stop', [live, claude]).map((entry) => entry.wired), [true, null]);
  assert.deepEqual(wiringOf('claude-code', 'Stop', [live, claude]).map((entry) => entry.wired), [false, true], 'Claude Code reads an agy file as wiring nothing, as before');
  const broken = writeJson(join(dir, 'broken.json'), { a: { enabled: true }, b: { enabled: true } });
  assert.equal(wiringOf('agy', 'Stop', [broken])[0].wired, null, 'a file agyGroup refuses may wire the route');
  // agy's run takes its live file from the files declared agy=FILE alone: exactly one, never chosen by content.
  assert.equal(selectHarnessSettings('agy', [live]), live);
  assert.equal(selectHarnessSettings('agy', [live, live]), live, 'one file declared twice is one file');
  assert.equal(selectHarnessSettings('agy', []), null, 'no agy= file');
  assert.equal(selectHarnessSettings('agy', [live, broken]), null, 'two agy= files: the run cannot tell which is live');
  assert.equal(selectHarnessSettings('codex', [claude, live]), null, 'an agy file is never the Codex hooks table');
});

test('--settings agy=FILE declares an agy hooks file; any other item is untyped, and another HARNESS= prefix is a usage error', (t) => {
  // Break caught: an agy file inferred from its content, or a mistyped declaration read as an untyped path.
  assert.deepEqual(declaredSettings(['/h/claude.json', 'agy=/h/agy.json', '/h/a=b/hooks.json', './c=d.json', 'agy=rel/agy.json']),
    { settings: ['/h/claude.json', '/h/a=b/hooks.json', './c=d.json'], agy: ['/h/agy.json', 'rel/agy.json'] });
  assert.deepEqual(declaredSettings([]), { settings: [], agy: [] });
  for (const item of ['codex=/h/hooks.json', 'claude-code=/h/settings.json', 'gemini=/h/x.json', '=/h/x.json', 'c=d.json']) {
    assert.throws(() => declaredSettings([item]), /--settings .*: only agy=FILE is a declaration/, item);
  }
  assert.throws(() => declaredSettings(['agy=']), /--settings agy=FILE names no file/);
  const dir = scratch(t);
  const env = { PATH: '/usr/bin:/bin', HOME: dir, RELAY_STATE_DIR: join(dir, 'state'), LANG: 'C.UTF-8', GEMINI_API_KEY: 'fake-test-key' };
  const result = spawnSync(process.execPath, [CONTRACT, 'recovered', '--alarm', 'x', '--settings', `codex=${join(dir, 'hooks.json')}`], { encoding: 'utf8', env, timeout: 30000 });
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /--settings codex=.*: only agy=FILE is a declaration/);
});

test('a path holding = after a / stays an untyped Claude Code file for the Claude Code run', async (t) => {
  // Break caught: every item with an = read as a declaration, which would change the meaning of an untyped path.
  const dir = scratch(t);
  mkdirSync(join(dir, 'a=b'));
  const claudeFile = writeJson(join(dir, 'a=b', 'settings.json'), { hooks: { Stop: [{ hooks: [{ type: 'command', command: relayHook('Stop') }] }] } });
  const env = { PATH: '/usr/bin:/bin', HOME: dir, RELAY_STATE_DIR: join(dir, 'state') };
  await assert.rejects(main(['run', '--harness', 'claude-code', '--mode', 'print', '--reason', 'x', '--settings', claudeFile],
    { env, network: () => ['lo', 'eth0'], versionOf: () => assert.fail('nothing reaches version detection') }), /refusing to run: interfaces lo, eth0 are visible/);
});

/** A fake agy binary, the live and saved agy files, and the documented argv of a manual agy run. */
function agyRunFixture(t) {
  const dir = scratch(t), marker = join(dir, 'agy.marker');
  const binary = fakeBinary(join(dir, 'agy-1.6.1'), { marker });
  const live = writeJson(join(dir, 'live-agy-hooks.json'), hqAgyFile()), saved = writeJson(join(dir, 'saved-agy-hooks.json'), hqAgyFile());
  const env = { PATH: '/usr/bin:/bin', HOME: dir, RELAY_STATE_DIR: join(dir, 'state'), GEMINI_API_KEY: 'fake-test-key' };
  const argv = (overrides = {}) => {
    const options = { harness: 'agy', mode: 'interactive', reason: 'agy pilot under the host-use grant', 'selection-input': saved, settings: `agy=${live}`,
      'manifest-set': TEMPLATES, 'expect-binary-sha256': sha(binary), 'harness-bin': binary, ...overrides };
    return ['run', ...Object.entries(options).filter(([, value]) => value !== undefined).flatMap(([key, value]) => [`--${key}`, value])];
  };
  return { dir, marker, binary, live, saved, env, argv, network: () => ['lo'] };
}

test('the documented agy run argv parses against a fake host up to version detection; without --reason it is refused', async (t) => {
  const { binary, env, argv, network } = agyRunFixture(t), seen = [];
  const versionOf = (bin) => { seen.push(bin); return { error: 'stopped at version detection' }; };
  await assert.rejects(main(argv(), { env, network, versionOf }), /cannot read the agy version: stopped at version detection/);
  assert.deepEqual(seen, [realpathSync(binary)], 'version detection ran once, on the resolved binary');
  await assert.rejects(main(argv({ reason: undefined }), { env, network, versionOf }), /run needs --harness, --mode and --reason/);
  await assert.rejects(main(argv({ mode: 'print' }), { env, network, versionOf }), /agy is probed in interactive mode, not print/);
  assert.equal(seen.length, 1);
});

test('agy needs --selection-input and --expect-binary-sha256; other harnesses and commands refuse them', async (t) => {
  // Break caught: a run of agy planning over the live file, or --selection-input accepted where it means nothing.
  const { dir, env, argv, network, saved, live } = agyRunFixture(t);
  const versionOf = () => assert.fail('nothing reaches version detection');
  await assert.rejects(main(argv({ 'selection-input': undefined }), { env, network, versionOf }), /run --harness agy needs --selection-input FILE/);
  await assert.rejects(main(argv({ 'expect-binary-sha256': undefined }), { env, network, versionOf }), /run --harness agy needs --expect-binary-sha256 SHA/);
  await assert.rejects(main(argv({ 'expect-binary-sha256': 'ABC' }), { env, network, versionOf }), /64 lowercase hex digits/);
  await assert.rejects(main(argv({ 'selection-input': live }), { env, network, versionOf }), /is the declared live settings file/);
  const claudeFile = writeJson(join(dir, 'claude.json'), { permissions: {} });
  await assert.rejects(main([...argv(), '--settings', claudeFile], { env, network, versionOf: () => ({ error: 'stopped at version detection' }) }),
    /cannot read the agy version/, 'an untyped file beside the agy= file is allowed and never read as agy');
  await assert.rejects(main(argv({ settings: claudeFile, 'selection-input': saved }).concat(['--settings', claudeFile]), { env, network, versionOf: () => ({ error: 'x' }) }),
    /run --harness agy needs exactly one --settings agy=FILE/);
  const codexHooks = writeJson(join(dir, 'codex-hooks.json'), { hooks: {} });
  await assert.rejects(main(['run', '--harness', 'codex', '--mode', 'interactive', '--reason', 'x', '--settings', codexHooks, '--selection-input', saved], { env, network, versionOf }),
    /go with --harness agy only, not codex/);
  await assert.rejects(main(['recovered', '--alarm', 'x', '--settings', live, '--selection-input', saved], { env, network, versionOf }), /never a wiring path/);
  await assert.rejects(main(['probe', '--harness', 'agy', '--mode', 'interactive', '--version', AGY_VERSION, '--run-dir', dir, '--harness-bin', saved, '--expect-binary-sha256', 'a'.repeat(64)],
    { env, probe: () => assert.fail('the probe does not start') }), /probe --harness agy needs --selection-input FILE/);
  await assert.rejects(main(['probe', '--harness', 'codex', '--mode', 'interactive', '--version', '0.177.3', '--run-dir', dir, '--harness-bin', '/usr/bin/true', '--selection-input', saved],
    { env, probe: () => assert.fail('the probe does not start') }), /go with --harness agy only, not codex/);
});

test('the agy run needs exactly one --settings agy=FILE: an untyped live file, none or two are refused before anything runs', async (t) => {
  // Break caught: the agy run accepted with no agy= file, its live file inferred from an untyped one, or one of two picked.
  const { dir, env, argv, network, live, marker } = agyRunFixture(t);
  const versionOf = () => assert.fail('nothing reaches version detection');
  await assert.rejects(main(argv({ settings: live }), { env, network, versionOf }), /run --harness agy needs exactly one --settings agy=FILE, the live agy hooks file \(none was declared/);
  const other = writeJson(join(dir, 'other-agy-hooks.json'), hqAgyFile());
  await assert.rejects(main([...argv(), '--settings', `agy=${other}`], { env, network, versionOf }), /needs exactly one --settings agy=FILE.*\(2 were declared/);
  const unreadable = writeJson(join(dir, 'disabled-agy-hooks.json'), { hq: { enabled: false } });
  await assert.rejects(main(argv({ settings: `agy=${unreadable}` }), { env, network, versionOf }), /--settings agy=.*disabled-agy-hooks\.json is not a readable agy hooks file: agy hooks file: group hq is not enabled/);
  assert.equal(existsSync(marker), false, 'the binary never ran');
  assert.equal(existsSync(storePath('agy', env)), false, 'no attempt was reserved');
});

test('a launcher binary is refused for agy, from --harness-bin, $AGY_BIN or PATH, and never runs', async (t) => {
  const { dir, env, argv, network } = agyRunFixture(t), marker = join(dir, 'launcher.marker'), bin = launcher(dir, marker);
  const versionOf = () => assert.fail('nothing reaches version detection');
  await assert.rejects(main(argv({ 'harness-bin': join(bin, 'agy') }), { env, network, versionOf }), /refusing to run agy: .*is not an ELF executable/);
  await assert.rejects(main(argv({ 'harness-bin': undefined }), { env: { ...env, PATH: `${bin}:/usr/bin:/bin` }, network, versionOf }), /refusing to run agy: no agy binary at .*\.local\/share\/agy\/agy/);
  await assert.rejects(main(argv({ 'harness-bin': undefined }), { env: { ...env, AGY_BIN: join(bin, 'agy') }, network, versionOf }), /is not an ELF executable/);
  assert.equal(existsSync(marker), false, 'the launcher never ran');
});

test('a starting sha256 other than --expect-binary-sha256 is refused before anything runs the binary, reserving no attempt', async (t) => {
  // Break caught (Review Focus 11): an unauthorized binary executed, or an attempt used up, before the identity check.
  const { env, argv, network, marker } = agyRunFixture(t);
  await assert.rejects(main(argv({ 'expect-binary-sha256': 'e'.repeat(64) }), { env, network, versionOf: fakeVersion }),
    new RegExp(`has sha256 [0-9a-f]{64}, not the granted --expect-binary-sha256 ${'e'.repeat(64)}; nothing was run and no attempt was reserved`));
  assert.equal(existsSync(marker), false, 'the binary never ran');
  assert.equal(existsSync(storePath('agy', env)), false, 'the attempt store is unchanged');
  assert.equal(existsSync(join(env.RELAY_STATE_DIR, 'contract-runs')), false, 'no run directory');
});

test('run hands the probe --selection-input and --expect-binary-sha256 beside the live --settings; the saved copy never enters the wiring scan', async (t) => {
  // Break caught (Review Focus 5): the saved selection copy reaching the probe as wiring, or changing the live wiring verdict.
  const { dir, env, argv, network, binary, live, saved } = agyRunFixture(t);
  let captured = null;
  const attempt = async (host, run) => {
    captured = { host, run, argv: host.command({ harness: run.harness, mode: run.mode, version: run.version, binary: run.binary, runDir: join(dir, 'run') }) };
    return { launched: true, attempt: 'fixture', outcome: 'failed-to-run', reason: 'fixture' };
  };
  assert.equal(await main(argv(), { env, network, versionOf: fakeVersion, attempt }), 1);
  assert.deepEqual([captured.run.harness, captured.run.version, captured.run.binary], ['agy', AGY_VERSION, realpathSync(binary)]);
  const after = (flag) => captured.argv[captured.argv.indexOf(flag) + 1];
  assert.deepEqual([after('--settings'), after('--selection-input'), after('--expect-binary-sha256'), after('--harness-bin')], [`agy=${live}`, saved, sha(binary), realpathSync(binary)]);
  let options = null;
  const probeArgv = captured.argv.slice(captured.argv.indexOf('probe'));
  assert.equal(await main(probeArgv, { env, probe: async (given) => { options = given; return 0; } }), 0);
  assert.deepEqual([options.harness, options.settings, options.selectionInput, options.expectSha256, options.manifestSets], ['agy', live, saved, sha(binary), [TEMPLATES]]);
  const untypedProbe = probeArgv.map((word) => (word === `agy=${live}` ? live : word));
  await assert.rejects(main(untypedProbe, { env, probe: () => assert.fail('the probe does not start') }), /probe --harness agy takes its --settings as agy=FILE/);

  const files = captured.host.settingsFiles({ cutovers: [] }, 'agy');
  assert.deepEqual(files, [live], 'only the live file is a wiring path');
  assert.deepEqual(captured.host.settingsFiles({ cutovers: [{ target: '/h/claude.json' }] }, 'claude-code'), ['/h/claude.json'],
    'an agy= file is never a Claude Code or Codex wiring path, and an agy alarm reads no cutover target');
  const verdict = () => JSON.stringify(wiringOf('agy', 'Stop', files, captured.host.readSettings));
  const before = verdict();
  writeJson(saved, unwiredStop());
  assert.equal(verdict(), before, 'a changed saved copy leaves the wiring verdict');
  rmSync(saved);
  assert.equal(verdict(), before, 'a removed saved copy leaves the wiring verdict');
});

test('run resolves the relative paths it is given before the probe starts in its own run directory', async (t) => {
  // Break caught: the runbook's relative --manifest-set looked up inside the run directory, which used up a granted live attempt.
  const { dir, env, argv, network, binary, live, saved } = agyRunFixture(t);
  const here = (file) => relative(process.cwd(), file), workload = writeJson(join(dir, 'workload.json'), {});
  let words = [];
  const attempt = async (host, run) => {
    words = host.command({ ...run, runDir: join(dir, 'run') });
    return { launched: true, attempt: 'fixture', outcome: 'failed-to-run', reason: 'fixture' };
  };
  const given = argv({ 'selection-input': here(saved), settings: `agy=${here(live)}`, 'manifest-set': here(TEMPLATES), 'harness-bin': here(binary), workload: here(workload) });
  await main([...given, '--manifest-set', `${here(TEMPLATES)}=${here(saved)}`], { env, network, versionOf: fakeVersion, attempt });
  const after = (flag) => words.flatMap((word, index) => (word === flag ? [words[index + 1]] : []));
  assert.deepEqual([after('--selection-input'), after('--settings'), after('--manifest-set'), after('--workload')],
    [[saved], [`agy=${live}`], [TEMPLATES, `${TEMPLATES}=${saved}`], [workload]]);
  assert.deepEqual(after('--harness-bin'), [realpathSync(binary)]);
});

test('an agy drift alarm names the live file, is listed by alarms, and recovered clears it once the live file no longer wires the route, never running PATH\'s agy', async (t) => {
  // Break caught: recovered resolving agy's installed version through PATH (hq's launcher), or a saved copy deciding recovery.
  const dir = scratch(t), live = writeJson(join(dir, 'live-agy-hooks.json'), hqAgyFile()), saved = writeJson(join(dir, 'saved-agy-hooks.json'), hqAgyFile());
  const blockFile = writeJson(join(dir, 'block.json'), agyBlock({ stopGuard: 'failed' }));
  const fixture = fixtureHost({ root: dir, behaviour: { args: ['block', blockFile] }, agySettings: [live] });
  const result = await runAttempt(fixture.host, { harness: 'agy', version: AGY_VERSION, mode: 'interactive', binary: '/usr/bin/true', by: 'manual: fixture', preflight: { ok: true } });
  assert.equal(result.outcome, 'completed');
  const drift = fixture.notices.filter((alarm) => alarm.kind === 'drift');
  assert.deepEqual(drift.map((alarm) => `${alarm.harness} ${alarm.event} ${alarm.role} ${alarm.check}`).sort(), ['agy Stop guard liveDelivery', 'agy Stop guard nativeReply']);
  const alarm = drift.find((entry) => entry.check === 'liveDelivery');
  assert.deepEqual(alarm.files, [live]);
  assert.ok(alarm.text.includes(`${live} wires Stop: no cutover is recorded for it; edit the relay hook command ending in Stop out of the Stop list of its agy hooks group by hand`), alarm.text);
  assert.ok(alarm.text.includes(`contract.mjs recovered --alarm ${alarm.id} --settings agy=FILE...`), alarm.text);

  const marker = join(dir, 'launcher.marker'), bin = launcher(dir, marker);
  const env = { PATH: bin, HOME: dir, RELAY_STATE_DIR: join(dir, 'state'), LANG: 'C.UTF-8', GEMINI_API_KEY: 'fake-test-key' };
  const cli = (...args) => spawnSync(process.execPath, [CONTRACT, ...args], { encoding: 'utf8', env, timeout: 30000 });
  const listed = cli('alarms');
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(listed.stdout.includes(alarm.id), 'alarms lists the agy alarm');
  const held = cli('recovered', '--alarm', alarm.id, '--settings', `agy=${live}`);
  assert.equal(held.status, 1, held.stderr);
  assert.match(held.stdout, /refused: .*live-agy-hooks\.json still wires Stop; the installed agy version is unknown has no liveDelivery observation/);
  writeJson(saved, unwiredStop());
  rmSync(saved);
  assert.equal(cli('recovered', '--alarm', alarm.id, '--settings', `agy=${live}`).status, 1, 'changing or removing the saved copy recovers nothing');
  writeJson(live, unwiredStop());
  const cleared = cli('recovered', '--alarm', alarm.id, '--settings', `agy=${live}`);
  assert.equal(cleared.status, 0, cleared.stdout + cleared.stderr);
  assert.match(cleared.stdout, /cleared: .*no relay hook for Stop remains/);
  assert.equal((await readStore(storePath('agy', fixture.env), 'agy')).alarms.find((entry) => entry.id === alarm.id).cleared.reason, 'no relay hook for Stop remains in ' + live);
  assert.equal(existsSync(marker), false, 'the launcher on PATH never ran');
});

/** One agy drift alarm on Stop, raised by a fixture attempt whose host declares `agySettings` and untyped `settings`. */
async function agyStopAlarm(dir, { agySettings, settings = [] }) {
  const blockFile = writeJson(join(dir, 'block.json'), agyBlock({ stopGuard: 'failed' }));
  const fixture = fixtureHost({ root: dir, behaviour: { args: ['block', blockFile] }, settings, agySettings });
  const result = await runAttempt(fixture.host, { harness: 'agy', version: AGY_VERSION, mode: 'interactive', binary: '/usr/bin/true', by: 'manual: fixture', preflight: { ok: true } });
  assert.equal(result.outcome, 'completed');
  const alarm = fixture.notices.find((entry) => entry.kind === 'drift' && entry.check === 'liveDelivery');
  const env = { PATH: '/usr/bin:/bin', HOME: dir, RELAY_STATE_DIR: join(dir, 'state'), LANG: 'C.UTF-8', GEMINI_API_KEY: 'fake-test-key' };
  const recovered = (...items) => spawnSync(process.execPath, [CONTRACT, 'recovered', '--alarm', alarm.id, ...items.flatMap((item) => ['--settings', item])],
    { encoding: 'utf8', env, timeout: 30000 });
  return { alarm, recovered };
}

test('an untyped file is never read as agy: hooks-less files, an enabled-carrying Claude Code value or hq\'s own agy file declared untyped hold no agy alarm', async (t) => {
  // Break caught (reviews M2, N2): an untyped file read as agy, so an empty Codex hooks file, a Claude Code settings file
  // without hooks or one with `sandbox.enabled` reads `wired: null` (or a stray agy file wires) and the agy alarm never clears.
  const dir = scratch(t), live = writeJson(join(dir, 'live-agy-hooks.json'), hqAgyFile());
  const empty = writeJson(join(dir, 'codex-hooks.json'), {});
  const claudeFile = writeJson(join(dir, 'claude-settings.json'), { permissions: { allow: [] }, model: 'x' });
  const sandbox = writeJson(join(dir, 'claude-sandbox.json'), { sandbox: { enabled: true }, permissions: {} });
  const stray = writeJson(join(dir, 'stray-agy-hooks.json'), hqAgyFile());
  const untyped = [empty, claudeFile, sandbox, stray];
  const { alarm, recovered } = await agyStopAlarm(dir, { agySettings: [live], settings: untyped });
  assert.deepEqual(alarm.files, [live], 'only the agy= file is named');
  const held = recovered(`agy=${live}`, ...untyped);
  assert.equal(held.status, 1, held.stderr);
  assert.match(held.stdout, /refused: .*live-agy-hooks\.json still wires Stop; /);
  assert.doesNotMatch(held.stdout, /cannot be read|stray-agy-hooks|claude-sandbox|codex-hooks|claude-settings/);
  writeJson(live, unwiredStop());
  const cleared = recovered(`agy=${live}`, ...untyped);
  assert.equal(cleared.status, 0, cleared.stdout + cleared.stderr);
  assert.match(cleared.stdout, new RegExp(`cleared: .*no relay hook for Stop remains in ${live}$`, 'm'));
});

test('an agy= file agyGroup refuses is wired: null and holds the agy alarm (a group without enabled, disabled, two groups, not JSON); recovered clears once it reads unwired', async (t) => {
  // Break caught (review N1): an agy= file agyGroup refuses read as wiring nothing, so recovered clears an agy alarm
  // while a relay line may remain.
  const dir = scratch(t), live = writeJson(join(dir, 'live-agy-hooks.json'), hqAgyFile());
  const group = hqAgyFile().hq, noEnabled = { ...group };
  delete noEnabled.enabled;
  const refused = {
    'group g is not enabled': { g: noEnabled },
    'group hq is not enabled': { hq: { ...group, enabled: false } },
    'expected exactly one group, found 2': { a: { enabled: true }, b: group },
    // A Claude Code settings file declared agy= is read as agy too, strictly: its `hooks` key is no enabled group.
    'group hooks is not enabled': { hooks: { Stop: [{ hooks: [{ type: 'command', command: relayHook('Stop') }] }] } },
  };
  for (const [error, value] of Object.entries(refused)) {
    const entry = wiringOf('agy', 'Stop', [writeJson(join(dir, 'probe.json'), value)])[0];
    assert.equal(entry.wired, null, error);
    assert.match(entry.error, new RegExp(error), error);
  }
  writeFileSync(join(dir, 'probe.json'), 'not json');
  assert.equal(wiringOf('agy', 'Stop', [join(dir, 'probe.json')])[0].wired, null, 'not JSON');

  const { alarm, recovered } = await agyStopAlarm(dir, { agySettings: [live] });
  assert.deepEqual(alarm.files, [live]);
  for (const [error, value] of Object.entries(refused)) {
    writeJson(live, value);
    const held = recovered(`agy=${live}`);
    assert.equal(held.status, 1, held.stderr);
    assert.match(held.stdout, new RegExp(`refused: .*live-agy-hooks\\.json cannot be read \\(agy hooks file: ${error}\\)`), error);
  }
  writeFileSync(live, '{ not json');
  assert.equal(recovered(`agy=${live}`).status, 1, 'a malformed agy= file holds the alarm');
  writeJson(live, unwiredStop());
  const cleared = recovered(`agy=${live}`);
  assert.equal(cleared.status, 0, cleared.stdout + cleared.stderr);
  assert.match(cleared.stdout, /cleared: .*no relay hook for Stop remains/);
});

/**
 * probeRun's agy seams: a selection run that runs the fake binary and records its identity (then `after`), and live
 * probes that run it and record `record(name, binary)` in probe.json.
 */
function agyProbeSeams({ selectionVersion = AGY_VERSION, after = () => {}, record = (probe, binary) => identityOf(binary) } = {}) {
  const calls = { selection: [], probes: [] };
  return {
    calls,
    selectionRun: async (options) => {
      calls.selection.push(options);
      runFake(options.harnessBin, ['selection']);
      prepareSelection({ settings: options.settings, output: options.output, side: options.side, harness: 'agy', planHooks, relayBin: join(root, 'bin/relay.js') });
      driveAgyRun(options.output, { binary: identityOf(options.harnessBin, selectionVersion) });
      after();
      return { runDir: options.output };
    },
    liveProbe: async ({ probe, output, harnessBin }) => {
      calls.probes.push(probe);
      mkdirSync(output, { recursive: true });
      runFake(harnessBin, [probe]);
      writeJson(join(output, 'probe.json'), { harness: 'agy', probe, binary: record(probe, harnessBin) });
      return agyProbes()[probe];
    },
  };
}

/** probeRun's options for an agy run over the fake binary. */
function agyProbeOptions(t, overrides = {}) {
  const fixture = agyRunFixture(t), runDir = join(fixture.dir, 'run');
  mkdirSync(runDir);
  return { fixture, options: { harness: 'agy', mode: 'interactive', version: AGY_VERSION, runDir, binary: fixture.binary, settings: fixture.live, selectionInput: fixture.saved,
    expectSha256: sha(fixture.binary), manifestSets: [TEMPLATES], workload: WORKLOAD, checkout: root, network: fixture.network, now: () => new Date('2026-12-21T10:05:00Z'),
    versionOf: fakeVersion, identityOf: () => ({ commit: 'c'.repeat(40), dirty: false }), ...overrides } };
}

test('an agy probe plans selection over --selection-input with agy\'s own bindings and writes a block parseQualification accepts', async (t) => {
  const { fixture, options } = agyProbeOptions(t);
  const seams = agyProbeSeams();
  const block = await probeRun({ ...options, selectionRun: seams.selectionRun, liveProbe: seams.liveProbe });
  assert.deepEqual(seams.calls.selection.map((call) => [call.settings, call.harnessBin, call.program]), [[fixture.saved, fixture.binary, null]], 'one selection run, over the saved copy');
  assert.deepEqual(seams.calls.probes, ['delivery', 'stop-retry', 'outer-timeout', 'outer-kill']);
  assert.deepEqual(block.routes.map(({ event, role }) => `${event}/${role}`), ['SessionStart/notice', 'SessionStart/observer', 'Stop/guard', 'Stop/observer']);
  for (const route of block.routes) {
    assert.equal(route.selection.status, 'passed', `${route.event}/${route.role}: ${route.selection.evidence.join('; ')}`);
    assert.equal(route.decode.status, 'passed', `${route.event}/${route.role}: the selection run's payloads against agy-route-templates.json`);
    assert.deepEqual(route.cases, ['all']);
    assert.equal(route.retryFlag.status, 'not-applicable');
  }
  parseQualification(JSON.stringify({ schema: 2, harness: 'agy', build: [], contract: [block] }));
  assert.deepEqual(runs(fixture.marker).map((args) => args[0]), ['--version', 'selection', 'delivery', 'stop-retry', 'outer-timeout', 'outer-kill', '--version']);
});

/** Runs probeMain and returns what it left: its exit code, failure.json and whether block.json exists. */
async function probeOutcome(options) {
  const code = await probeMain(options);
  const failure = join(options.runDir, 'failure.json');
  return { code, failure: existsSync(failure) ? JSON.parse(readFileSync(failure, 'utf8')) : null, block: existsSync(join(options.runDir, 'block.json')) };
}

test('an agy probe refuses a binary whose sha256 is not the granted one before its first --version', async (t) => {
  const { fixture, options } = agyProbeOptions(t, { expectSha256: 'f'.repeat(64) });
  const seams = agyProbeSeams();
  const outcome = await probeOutcome({ ...options, ...seams });
  assert.equal(outcome.code, 1);
  assert.equal(outcome.block, false);
  assert.match(outcome.failure.cause, new RegExp(`binary identity mismatch before the first --version: pinned .* sha256 ${'f'.repeat(64)} .*; found .* sha256 ${sha(fixture.binary)}`));
  assert.equal(existsSync(fixture.marker), false, 'the binary never ran');
});

test('a binary replaced by another of the same version between selection and a live probe is refused before the replacement runs', async (t) => {
  // Break caught (Review Focus 7 and 11): the live probe launching a replaced binary, its evidence entering the block.
  const { fixture, options } = agyProbeOptions(t);
  const replacement = join(fixture.dir, 'replacement.marker'), pinned = sha(fixture.binary);
  const seams = agyProbeSeams({ after: () => fakeBinary(fixture.binary, { marker: replacement, version: AGY_VERSION }) });
  const outcome = await probeOutcome({ ...options, ...seams });
  assert.equal(existsSync(replacement), false, 'the replacement never ran');
  assert.deepEqual(seams.calls.probes, [], 'no live probe launched');
  assert.equal(outcome.code, 1);
  assert.equal(outcome.block, false, 'no block');
  assert.match(outcome.failure.cause, /binary identity mismatch before the delivery probe's launch/);
  assert.equal(outcome.failure.pinned.sha256, pinned);
  assert.equal(outcome.failure.found.sha256, sha(fixture.binary));
  assert.notEqual(outcome.failure.found.sha256, pinned);
  assert.equal(outcome.failure.established, false);
});

test('a run that recorded an inner version other than the pin is refused, and an IdentityMismatch never becomes an unknown cell', async (t) => {
  // Break caught: the per-probe catch swallowing the mismatch into an unknown cell, so the rest of the block is written.
  const innerAt = (name) => (probe, binary) => ({ ...identityOf(binary), ...(probe === name ? { version: '1.6.2' } : {}) });
  for (const [label, seamOptions, when, launched] of [
    ['selection', { selectionVersion: '1.6.2' }, /after the selection run: .*found .* version 1\.6\.2/, []],
    ['delivery', { record: innerAt('delivery') }, /after the delivery probe: .*found .* version 1\.6\.2/, ['delivery']],
    ['outer-kill', { record: innerAt('outer-kill') }, /after the outer-kill probe/, ['delivery', 'stop-retry', 'outer-timeout', 'outer-kill']],
  ]) {
    const { options } = agyProbeOptions(t);
    const seams = agyProbeSeams(seamOptions);
    const outcome = await probeOutcome({ ...options, ...seams });
    assert.equal(outcome.block, false, `${label}: no block`);
    assert.match(outcome.failure?.cause ?? '', when, label);
    assert.equal(outcome.failure.found.version, '1.6.2', label);
    assert.deepEqual(seams.calls.probes, launched, `${label}: nothing launched after the mismatch`);
  }
  assert.ok(new IdentityMismatch('x', { path: '/a', sha256: 'a', version: '1' }, null) instanceof Error);
});

/**
 * The binary identity probes/agy.mjs prepare records (as the agy selection run and every live agy probe call it) for
 * a fake binary run through marker-binary.mjs. The Gemini stand-in it starts is stopped before this returns.
 */
async function preparedIdentity(binary, dir) {
  const run = mkdtempSync(join(dir, 'prepare-'));
  const dirs = Object.fromEntries(['requests', 'work', 'state'].map((name) => [name, join(run, name)]));
  for (const path of Object.values(dirs)) mkdirSync(path, { recursive: true });
  const owner = ownedProcesses({ timeoutMs: 30000 });
  try {
    const session = await agy.prepare({ root: run, dirs, harnessBin: binary, hostEnv: { HOME: join(dir, 'host-home') }, harnessExec: (path) => [process.execPath, MARKER_BINARY, path],
      settings: '{}\n', owner, definition: { script: () => () => ({ text: 'unused' }) }, timeline: join(run, 'timeline.jsonl') });
    await session.stop();
    return session.record.binary;
  } finally {
    owner.close();
  }
}

test('an agy --version with a pre-release suffix pins the version agy\'s prepare records, so the run writes its block rather than an IdentityMismatch', async (t) => {
  // Break caught (review M1): the contract pin (host.mjs readVersion) and agy's prepare reading --version with different
  // parsers, so a suffixed version reserves an attempt, launches the binary and then refuses as IdentityMismatch.
  const suffixed = '1.6.1-rc.1';
  const { fixture, options } = agyProbeOptions(t);
  fakeBinary(fixture.binary, { marker: fixture.marker, version: suffixed });
  const script = join(fixture.dir, 'agy-suffixed');
  writeFileSync(script, `#!/bin/sh\necho "agy ${suffixed}"\n`, { mode: 0o755 });
  const pinned = readVersion(script, '/usr/bin:/bin');
  assert.deepEqual(pinned, { version: '1.6.1' }, 'the contract run pins the dotted version');
  const recorded = await preparedIdentity(fixture.binary, fixture.dir);
  const seams = agyProbeSeams({ selectionVersion: recorded.version, record: () => recorded });
  const outcome = await probeOutcome({ ...options, version: pinned.version, expectSha256: sha(fixture.binary), ...seams });
  assert.equal(outcome.failure?.cause, undefined, 'no failure');
  assert.equal(outcome.code, 0);
  assert.equal(outcome.block, true);
  assert.deepEqual(recorded, identityOf(fixture.binary, pinned.version), 'prepare records the pinned version');
});

test('readVersion and agy\'s prepare read the same version from the same --version output', async (t) => {
  // Break caught (review M1): either side keeping a parser of its own.
  const dir = scratch(t), marker = join(dir, 'agy.marker');
  for (const [printed, version] of [['1.6.1-rc.1', '1.6.1'], ['1.6.1+build.7', '1.6.1'], ['1.7', '1.7'], ['1.6.2', '1.6.2']]) {
    const binary = fakeBinary(join(dir, `agy-${printed}`), { marker, version: printed }), script = join(dir, `agy-${printed}.sh`);
    writeFileSync(script, `#!/bin/sh\necho "agy ${printed}"\n`, { mode: 0o755 });
    assert.deepEqual(readVersion(script, '/usr/bin:/bin'), { version }, `readVersion of agy ${printed}`);
    assert.equal((await preparedIdentity(binary, dir)).version, version, `prepare of agy ${printed}`);
  }
});

test('hourly contract watch over widened Claude SessionStart keeps one relay writer, shows clear interactively, marks clear not-applicable in print, and preserves pre-cutover hosts', async (t) => {
  // Break caught (hq-98b239 design §6, review round 8 M1 & I2): planHooks defaults to startup|resume; laying it over
  // widened startup|resume|clear settings left two relay writers and an unshown clear case, while unquoted PATH=...
  // broke commandWords. Pre-cutover startup|resume hosts must stay on startup|resume so clear is not published early.
  const workload = join(root, 'scripts/hook-qualification/workload.json');
  const bindings = bindingsFor('claude-code');
  const compactCmd = "/usr/bin/env -u CLAUDE_ENV_FILE 'PATH=/home/u/.local/bin:/usr/bin:/bin' /usr/bin/python3 ~/lore/hooks/claude-profile";
  const hostSettingsFor = (relayMatcher) => ({ hooks: {
    SessionStart: [
      { matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', timeout: 5, command: 'lore hook checkout-rules' }] },
      { matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 5, command: 'tasks notices --pretty' }] },
      { matcher: relayMatcher, hooks: [{ type: 'command', timeout: 600, command: relayHook('SessionStart') }] },
      { matcher: 'compact', hooks: [{ type: 'command', timeout: 5, command: compactCmd }] },
    ],
    Stop: [{ hooks: [{ type: 'command', timeout: 600, command: relayHook('Stop') }] }],
  } });

  const manifestDir = join(scratch(t), 'claude-start-manifest');
  mkdirSync(join(manifestDir, 'fixture', 'cwd'), { recursive: true });
  const manifestFile = join(manifestDir, 'start.json');
  writeFileSync(manifestFile, JSON.stringify({ schema: 1, host: 'host-a', manifests: [{
    harness: 'claude-code', event: 'SessionStart', fixture: 'fixture',
    payload: { session_id: 's1', transcript_path: '/t/s1.jsonl', hook_event_name: 'SessionStart', source: 'startup', model: 'claude-haiku-5-5' },
  }] }));

  const runClaudeWatch = async (name, { relayMatcher, mode }) => {
    const dir = join(scratch(t), name), hostSettings = join(dir, 'settings.json'), runDir = join(dir, 'run');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(hostSettings, JSON.stringify(hostSettingsFor(relayMatcher), null, 2));
    let plannedSettings = null;
    const findings = await harnessSelection({
      harness: 'claude-code', runDir, mode, version: '2.1.355', binary: '/usr/bin/claude', label: `claude-watch-${name}`,
      bindings, settings: hostSettings, manifestSets: [manifestFile], workload, checkout: root,
      run: async ({ settings, output, side, mode: runMode, program }) => {
        if (program === null) plannedSettings = JSON.parse(readFileSync(settings, 'utf8'));
        const prepared = prepareSelection({ settings, output, side });
        writeFileSync(join(prepared.runDir, 'probe.json'), JSON.stringify({ side, sleep: 0, mode: runMode, program: program ?? 'default' }));
        writeFileSync(join(prepared.runDir, 'claude-version.txt'), '2.1.355 (Claude Code)\n');
        const cwd = join(prepared.runDir, 'work');
        const s1 = '11111111-1111-4111-8111-111111111111', s2 = '22222222-2222-4222-8222-222222222222';
        if (program === null) {
          const settingsFile = join(prepared.runDir, 'home/.claude/settings.json');
          fireHooks(settingsFile, { session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-haiku-5-5' });
          fireHooks(settingsFile, { session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, hook_event_name: 'Stop', stop_hook_active: false });
          fireHooks(settingsFile, { session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, hook_event_name: 'SessionStart', source: 'resume', model: 'claude-haiku-5-5' });
          fireHooks(settingsFile, { session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, hook_event_name: 'Stop', stop_hook_active: false });
          if (runMode === 'interactive' && relayMatcher === 'startup|resume|clear') {
            fireHooks(settingsFile, { session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd, hook_event_name: 'SessionStart', source: 'clear' });
            fireHooks(settingsFile, { session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd, hook_event_name: 'Stop', stop_hook_active: false });
          }
        }
        return prepared;
      },
    });
    return { findings, plannedSettings };
  };

  // Widened interactive: one relay writer (startup|resume|clear), compact group kept, clear shown & decoded.
  const wideInt = await runClaudeWatch('wide-interactive', { relayMatcher: 'startup|resume|clear', mode: 'interactive' });
  const relayGroupsInt = wideInt.plannedSettings.hooks.SessionStart.filter((g) => g.hooks.some((h) => h.command.includes('relay.js')));
  assert.equal(relayGroupsInt.length, 1, 'exactly one relay SessionStart writer');
  assert.equal(relayGroupsInt[0].matcher, 'startup|resume|clear');
  assert.ok(wideInt.plannedSettings.hooks.SessionStart.some((g) => g.matcher === 'compact' && g.hooks[0].command === compactCmd));
  assert.equal(wideInt.findings.selection('SessionStart').finding.status, 'passed', wideInt.findings.selection('SessionStart').finding.evidence.join('; '));
  assert.deepEqual(wideInt.findings.selection('SessionStart').cases, ['clear', 'resume', 'startup']);
  assert.equal(wideInt.findings.decode('SessionStart').status, 'passed', wideInt.findings.decode('SessionStart').evidence.join('; '));

  // Widened print: one relay writer, clear not-applicable in print, selection & decode pass on startup|resume.
  const widePrint = await runClaudeWatch('wide-print', { relayMatcher: 'startup|resume|clear', mode: 'print' });
  assert.equal(widePrint.plannedSettings.hooks.SessionStart.filter((g) => g.hooks.some((h) => h.command.includes('relay.js'))).length, 1);
  assert.equal(widePrint.findings.selection('SessionStart').finding.status, 'passed', widePrint.findings.selection('SessionStart').finding.evidence.join('; '));
  assert.deepEqual(widePrint.findings.selection('SessionStart').cases, ['resume', 'startup']);
  assert.match(widePrint.findings.selection('SessionStart').finding.evidence[0], /case clear: not applicable in print mode/);
  assert.equal(widePrint.findings.decode('SessionStart').status, 'passed', widePrint.findings.decode('SessionStart').evidence.join('; '));

  // Pre-cutover interactive: stays on startup|resume, never widens or publishes clear prematurely (Sequencing I2).
  const preInt = await runClaudeWatch('pre-interactive', { relayMatcher: 'startup|resume', mode: 'interactive' });
  const relayGroupsPre = preInt.plannedSettings.hooks.SessionStart.filter((g) => g.hooks.some((h) => h.command.includes('relay.js')));
  assert.equal(relayGroupsPre.length, 1);
  assert.equal(relayGroupsPre[0].matcher, 'startup|resume');
  assert.equal(preInt.findings.selection('SessionStart').finding.status, 'passed');
  assert.deepEqual(preInt.findings.selection('SessionStart').cases, ['resume', 'startup']);

  // Duplicate or unsupported host SessionStart relay shapes are refused explicitly instead of appending a second writer.
  for (const [label, sessionStart, pattern] of [
    ['two groups', [...hostSettingsFor('startup|resume|clear').hooks.SessionStart, { matcher: 'startup|resume', hooks: [{ type: 'command', timeout: 600, command: relayHook('SessionStart') }] }], /duplicate relay writers/],
    ['two hooks in one group', [{ matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 600, command: relayHook('SessionStart') }, { type: 'command', timeout: 600, command: relayHook('SessionStart') }] }], /duplicate relay writers/],
    ['shared group with native', [{ matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 5, command: 'tasks notices --pretty' }, { type: 'command', timeout: 600, command: relayHook('SessionStart') }] }], /shares its group/],
    ['widened onto compact', [{ matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', timeout: 600, command: relayHook('SessionStart') }] }], /unsupported/],
    ['wildcard matcher', [{ matcher: '*', hooks: [{ type: 'command', timeout: 600, command: relayHook('SessionStart') }] }], /unsupported/],
    ['reordered pre-cutover', [{ matcher: 'resume|startup', hooks: [{ type: 'command', timeout: 600, command: relayHook('SessionStart') }] }], /unsupported/],
  ]) {
    const badDir = join(scratch(t), `bad-${label.replace(/\s+/g, '-')}`), badSettings = join(badDir, 'settings.json');
    mkdirSync(badDir, { recursive: true });
    writeFileSync(badSettings, JSON.stringify({ hooks: { SessionStart: sessionStart, Stop: hostSettingsFor('startup|resume').hooks.Stop } }, null, 2));
    await assert.rejects(harnessSelection({ harness: 'claude-code', runDir: join(badDir, 'run'), mode: 'interactive', version: '2.1.355',
      binary: '/usr/bin/claude', label, bindings, settings: badSettings, manifestSets: [manifestFile], workload, checkout: root }), pattern, label);
  }
});
