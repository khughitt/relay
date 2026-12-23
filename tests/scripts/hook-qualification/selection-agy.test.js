import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planHooks } from '../../../src/install/hooks.js';
import { agyGroup } from '../../../scripts/hook-qualification/agy-hooks.mjs';
import { selectionFinding } from '../../../scripts/hook-qualification/contract/cells.mjs';
import { commandWords, parseRelayHookCommand } from '../../../scripts/hook-qualification/hook-settings.mjs';
import { judgeRoute, prepareSelection, recordedVersion, runSelection } from '../../../scripts/hook-qualification/selection.mjs';
import { agyConversations, judgeAgySelection, recordedBinary } from '../../../scripts/hook-qualification/selection-agy.mjs';
import { CONVERSATION_A, CONVERSATION_B, agyPayload, driveAgyRun, hqAgyFile } from '../../fixtures/agy-selection.mjs';

// The recorder rewrite of hq's file, the per-conversation verdict and the conversation driver.

const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const selection = join(root, 'scripts/hook-qualification/selection.mjs');
const childEnv = (home) => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
const scratch = (t) => { const dir = mkdtempSync(join(tmpdir(), 'relay-selection-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value, null, 2)); };
const invoke = (dir, args) => spawnSync(process.execPath, [selection, ...args], { encoding: 'utf8', env: childEnv(dir) });
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A prepared agy selection run from an hq-shaped file. @param {any} t @param {any} [file] */
async function agyPrepared(t, file = hqAgyFile()) {
  const dir = scratch(t), source = join(dir, 'agy-hooks.json'), runDir = join(dir, 'agy-run');
  writeFileSync(source, `${JSON.stringify(file, null, 2)}\n`);
  prepareSelection({ settings: source, output: runDir, side: 'candidate', harness: 'agy', planHooks, relayBin: join(root, 'bin/relay.js') });
  return { dir, source, runDir };
}

/** Judges both routes of an agy run against the driver's recorded conversations. @param {string} runDir */
async function judgeAgy(runDir) {
  return judgeAgySelection(runDir, { expected: agyConversations(runDir) });
}

test('agy prepare replaces each deployed relay line with the planned one and leaves no host command in the recorder file', async (t) => {
  // Break caught: a host command (relay v0.5.0, the bridge, harness-state-refresh, lore) running inside the probe, or two relay lines on one event.
  const { source, runDir } = await agyPrepared(t);
  const before = sha(`${JSON.stringify(hqAgyFile(), null, 2)}\n`);
  const { name, table } = agyGroup(readFileSync(join(runDir, 'home/.gemini/config/hooks.json'), 'utf8'));
  assert.equal(name, 'hq');
  assert.deepEqual(Object.keys(table).sort(), ['PreToolUse', 'SessionStart', 'Stop']);
  for (const [event, entries] of Object.entries(table)) {
    entries.forEach((entry, index) => {
      assert.deepEqual(Object.keys(entry).sort(), entry.timeout === undefined ? ['command', 'type'] : ['command', 'timeout', 'type']);
      assert.deepEqual(commandWords(entry.command), [process.execPath, selection, 'record', runDir, 'candidate', event, String(index), '0'], `${event} ${index}`);
    });
  }
  const text = readFileSync(join(runDir, 'home/.gemini/config/hooks.json'), 'utf8');
  for (const host of ['relay-0.5.0', 'agy-hook', 'harness-state-refresh', 'lore', 'mindful', 'healing', '/home/u/']) assert.equal(text.includes(host), false, host);
  const expected = readJson(join(runDir, 'expected-entries.json'));
  const relayOf = (entry) => parseRelayHookCommand(commandWords(entry.command));
  for (const event of ['SessionStart', 'Stop']) {
    const relays = expected[event].filter((entry) => relayOf(entry) !== null);
    assert.equal(relays.length, 1, event);
    assert.deepEqual(relayOf(relays[0]), { entry: join(root, 'bin/relay.js'), harness: 'agy', outer: '60000', config: join(runDir, 'cfg/subscribers.json'), event });
  }
  assert.deepEqual(expected.SessionStart.map((entry) => entry.index), [0, 1, 2, 3]);
  assert.equal(relayOf(expected.SessionStart[2]).entry, join(root, 'bin/relay.js'), 'the planned line takes the deployed line\'s place');
  assert.equal(expected.Stop[1].command, '/home/u/.local/bin/agy-hook Stop --guard /home/u/.local/bin/stop-guard');
  assert.equal(relayOf(expected.PreToolUse[0]).entry, '/opt/relay-0.5.0/bin/relay.js', 'a relay line outside the agy bindings is only recorded');
  assert.equal(sha(readFileSync(source)), before, 'the saved selection input is never written');
  assert.equal(readFileSync(join(runDir, 'source.sha256'), 'utf8'), `${before}  ${source}\n`);
  assert.deepEqual(readJson(join(runDir, 'probe.json')), { harness: 'agy', side: 'candidate', sleep: 0 });
  // Two deployed relay lines on one event collapse to the one planned line.
  const doubled = hqAgyFile();
  doubled.hq.Stop.push({ ...doubled.hq.Stop[0] });
  const twice = await agyPrepared(t, doubled);
  assert.equal(readJson(join(twice.runDir, 'expected-entries.json')).Stop.filter((entry) => relayOf(entry) !== null).length, 1);
});

test('agy prepare refuses a file with no deployed relay line on a binding, a matcher on a binding event and a sleep', async (t) => {
  // Break caught: a selection run that silently times no relay line, or a pooled matcher case agy does not have.
  const dir = scratch(t);
  const attempt = (file, extra = {}, name = 'run') => {
    const source = join(dir, `${name}.json`);
    writeFileSync(source, JSON.stringify(file));
    return () => prepareSelection({ settings: source, output: join(dir, name), side: 'candidate', harness: 'agy', planHooks, relayBin: join(root, 'bin/relay.js'), ...extra });
  };
  const noRelay = hqAgyFile();
  noRelay.hq.Stop.shift();
  assert.throws(attempt(noRelay, {}, 'no-relay'), /Stop: no deployed relay line/);
  const matcher = hqAgyFile();
  matcher.hq.SessionStart = [{ matcher: 'startup', hooks: matcher.hq.SessionStart }];
  assert.throws(attempt(matcher, {}, 'matcher'), /SessionStart: agy has no matcher/);
  assert.throws(attempt(hqAgyFile(), { sleep: 2 }, 'sleep'), /agy selection takes no --sleep/);
  assert.throws(attempt(hqAgyFile(), { planHooks: undefined }, 'no-plan'), /planHooks/);
  assert.throws(attempt(hqAgyFile(), { side: 'both' }, 'side'), /--side must be baseline or candidate/);
});

test('agy prepare runs from the CLI against a relay checkout', (t) => {
  const dir = scratch(t), source = join(dir, 'agy-hooks.json'), runDir = join(dir, 'cli-run');
  writeFileSync(source, JSON.stringify(hqAgyFile()));
  const result = invoke(dir, ['prepare', '--harness', 'agy', '--relay', root, '--settings', source, '--output', runDir, '--side', 'candidate']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).events, { SessionStart: 4, Stop: 3, PreToolUse: 1 });
});

test('the agy verdict passes each conversation showing every selected entry once on SessionStart and on Stop', async (t) => {
  // Break caught: a verdict that never passes cannot qualify agy; case all is the one case agy has.
  const { runDir } = await agyPrepared(t);
  driveAgyRun(runDir);
  const report = await judgeAgy(runDir);
  assert.equal(report.ok, true, JSON.stringify(report));
  for (const event of ['SessionStart', 'Stop']) {
    const route = report.routes[event];
    assert.deepEqual(route.cases, ['all']);
    assert.equal(route.version, '1.6.1');
    assert.equal(route.mode, 'interactive');
    assert.ok(route.checks.every((line) => line.endsWith(' PASS')), route.checks.join('\n'));
    assert.ok(route.checks.some((line) => line.startsWith(`${event} conversation A (${CONVERSATION_A}) expected`)), route.checks.join('\n'));
    assert.ok(route.checks.some((line) => line.startsWith(`${event} conversation B (${CONVERSATION_B}) expected`)), route.checks.join('\n'));
    assert.equal(selectionFinding('label', route, event).finding.status, 'passed');
  }
});

test('the agy verdict fails a missing dispatch, a duplicate entry and a cross-conversation entry, each as drift', async (t) => {
  // Break caught (Review Focus 1): judgeRoute's pooled grouping passes entries seen in different conversations or a missing second dispatch.
  const home = (runDir) => join(runDir, 'home');
  const fixtures = {
    missing: { route: 'Stop', drive: () => ({ b: { Stop: { skip: [1] } } }) },
    duplicate: { route: 'SessionStart', drive: () => ({ a: { SessionStart: { twice: [2] } } }) },
    // In conversation A's window, entry 1 of Stop reports conversation B: per conversation, A misses it and B has it twice.
    cross: { route: 'Stop', drive: (runDir) => ({ a: { Stop: { payloadFor: { 1: agyPayload('Stop', CONVERSATION_B, home(runDir)) } } } }) },
    // Swapped: each window fires entry 1 under the other conversation, so per-conversation counts alone would balance.
    swapped: { route: 'Stop', drive: (runDir) => ({ a: { Stop: { payloadFor: { 1: agyPayload('Stop', CONVERSATION_B, home(runDir)) } } },
      b: { Stop: { payloadFor: { 1: agyPayload('Stop', CONVERSATION_A, home(runDir)) } } } }) },
    // A third conversation that no driver window expected.
    stranger: { route: 'SessionStart', drive: (runDir) => ({ b: { SessionStart: { payloadFor: { 0: agyPayload('SessionStart', 'c0ffee00-0000-4000-8000-000000000000', home(runDir)) } } } }) },
  };
  for (const [name, { route, drive }] of Object.entries(fixtures)) {
    const { runDir } = await agyPrepared(t);
    driveAgyRun(runDir, drive(runDir));
    const report = await judgeAgy(runDir);
    assert.equal(report.ok, false, name);
    const judged = report.routes[route];
    assert.ok(judged.checks.some((line) => line.endsWith(' FAIL')), `${name}: ${judged.checks.join('\n')}`);
    assert.deepEqual(judged.cases, [], name);
    assert.equal(selectionFinding('label', judged, route).finding.status, 'drift', `${name}: ${judged.checks.join('\n')}`);
    const other = route === 'Stop' ? 'SessionStart' : 'Stop';
    assert.equal(selectionFinding('label', report.routes[other], other).finding.status, 'passed', `${name}: the other route is untouched`);
  }
});

test('the agy verdict fails a driver window with no single conversation, a timed-out turn and a repeated conversation as drift', async (t) => {
  // Break caught: a /new that starts no new conversation, or a turn that never completed, read as a pass or as inconclusive.
  const cases = {
    none: (list) => [list[0], { ...list[1], conversationId: null, seen: [] }],
    timeout: (list) => [list[0], { ...list[1], completed: false }],
    same: (list) => [list[0], { ...list[1], conversationId: list[0].conversationId }],
    one: (list) => [list[0]],
  };
  for (const [name, conversations] of Object.entries(cases)) {
    const { runDir } = await agyPrepared(t);
    driveAgyRun(runDir, { conversations });
    const report = await judgeAgy(runDir);
    assert.equal(report.ok, false, name);
    for (const event of ['SessionStart', 'Stop']) assert.equal(selectionFinding('label', report.routes[event], event).finding.status, 'drift', name);
  }
});

test('only an unreadable or incomplete agy run directory leaves the verdict unestablished', async (t) => {
  // Break caught: a crashed session judged as drift, or a missing conversation record judged at all.
  const { runDir } = await agyPrepared(t);
  assert.throws(() => agyConversations(runDir), /conversations\.json/);
  driveAgyRun(runDir);
  const expected = agyConversations(runDir);
  rmSync(join(runDir, 'expected-entries.json'));
  assert.throws(() => judgeAgySelection(runDir, { expected }), /expected-entries\.json/);
  assert.equal(selectionFinding('label', { error: 'incomplete' }, 'Stop').finding.status, 'unknown');
  const bad = await agyPrepared(t);
  driveAgyRun(bad.runDir);
  writeFileSync(join(bad.runDir, 'conversations.json'), JSON.stringify({ schema: 1, conversations: [{ label: 'A' }] }));
  assert.throws(() => agyConversations(bad.runDir), /conversations\.json is incomplete/);
});

test('the agy verdict runs from the CLI and judgeRoute refuses an agy run', async (t) => {
  // Break caught: the pooled matcher grouping judging an agy run.
  const { runDir } = await agyPrepared(t);
  driveAgyRun(runDir, { b: { Stop: { skip: [2] } } });
  const result = invoke(dirname(runDir), ['verdict', '--harness', 'agy', runDir]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /\(SessionStart, 1\.6\.1 interactive\) .*PASS/);
  assert.match(result.stdout, /Stop conversation B \([^)]+\) expected \[0,1,2\] fired \{"0":1,"1":1,"2":0\} case all FAIL/);
  assert.match(result.stdout, /SOME FAIL/);
  assert.throws(() => judgeRoute([runDir], { harness: 'agy', route: 'Stop', version: '1.6.1', mode: 'interactive' }), /judgeAgySelection/);
  assert.throws(() => judgeRoute([runDir], { route: 'Stop', version: '1.6.1', mode: 'interactive' }), /judgeAgySelection/);
});

test('the agy selection run records the binary identity beside its version', async (t) => {
  // Break caught: Task 7's identity check reading a version with no binary path or digest.
  const { runDir } = await agyPrepared(t);
  const binary = { path: '/opt/agy/1.6.1/agy', sha256: 'b'.repeat(64), version: '1.6.1' };
  driveAgyRun(runDir, { binary });
  assert.equal(recordedVersion(runDir, 'agy'), '1.6.1');
  assert.deepEqual(recordedBinary(runDir), binary);
  writeJson(join(runDir, 'probe.json'), { ...readJson(join(runDir, 'probe.json')), binary: { path: 'agy', sha256: 'x', version: '1.6.1' } });
  assert.throws(() => recordedBinary(runDir), /binary identity/);
  assert.throws(() => recordedVersion(runDir, 'agy'), /binary identity/);
});

const hasTmux = spawnSync('sh', ['-c', 'command -v tmux'], { env: { PATH: '/usr/bin:/bin' } }).status === 0;
const FAKE_AGY = join(root, 'tests/fixtures/fake-agy.mjs');

/** A scratch directory whose cleanup, also on failure or timeout, ends every process naming it, then removes it. */
const fakeRunDir = (t) => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'relay-selection-agy-')));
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

test('a fake agy selection run drives conversation A, then /new and conversation B, and its verdict passes', { skip: !hasTmux, timeout: 180000 }, async (t) => {
  // Break caught: a driver that records one conversation, or a selection run whose record names no binary.
  const path = fakeRunDir(t), source = join(path, 'agy-hooks.json'), output = join(path, 'run');
  writeFileSync(source, JSON.stringify(hqAgyFile()));
  const binary = join(path, 'agy-bin', 'agy');
  mkdirSync(dirname(binary), { recursive: true });
  writeFileSync(binary, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]), Buffer.from(' fake agy, never executed\n')]), { mode: 0o755 });
  await runSelection({ harness: 'agy', settings: source, output, side: 'candidate', mode: 'interactive', harnessBin: binary, hostEnv: { HOME: join(path, 'host-home') },
    harnessExec: () => [process.execPath, FAKE_AGY, 'gemini-fake-main'], network: () => ['lo'], turnTiming: { quietMs: 1000, limitMs: 30000 } });
  assert.deepEqual(recordedBinary(output), { path: binary, sha256: sha(readFileSync(binary)), version: '1.6.1' });
  const conversations = readJson(join(output, 'conversations.json')).conversations;
  assert.deepEqual(conversations.map((item) => [item.label, item.completed, typeof item.conversationId]), [['A', true, 'string'], ['B', true, 'string']]);
  assert.notEqual(conversations[0].conversationId, conversations[1].conversationId);
  const report = await judgeAgy(output);
  assert.equal(report.ok, true, JSON.stringify(report.routes, null, 2));
});

test('a fake agy print selection run is one agy -p process per conversation, recorded as print, and its verdict passes', { timeout: 120000 }, async (t) => {
  // Break caught: a print run judged on a TUI session, or both prompts sent to one conversation.
  const path = fakeRunDir(t), source = join(path, 'agy-hooks.json'), output = join(path, 'run');
  writeFileSync(source, JSON.stringify(hqAgyFile()));
  const binary = join(path, 'agy');
  writeFileSync(binary, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]), Buffer.from(' fake agy, never executed\n')]), { mode: 0o755 });
  await runSelection({ harness: 'agy', settings: source, output, side: 'candidate', mode: 'print', harnessBin: binary, hostEnv: { HOME: join(path, 'host-home') },
    harnessExec: () => [process.execPath, FAKE_AGY, 'gemini-fake-main'], network: () => ['lo'] });
  assert.equal(readJson(join(output, 'probe.json')).mode, 'print');
  assert.deepEqual(readdirSync(output).filter((file) => /^(pane-|result-)/.test(file)).sort(), ['result-1.json', 'result-2.json']);
  const conversations = readJson(join(output, 'conversations.json')).conversations;
  assert.deepEqual(conversations.map((item) => item.conversationId), [1, 2].map((n) => readJson(join(output, `result-${n}.json`)).conversation_id));
  assert.notEqual(conversations[0].conversationId, conversations[1].conversationId);
  const report = await judgeAgy(output);
  assert.equal(report.ok, true, JSON.stringify(report.routes, null, 2));
  assert.equal(report.routes.Stop.mode, 'print');
});

test('a fake agy selection run refuses a visible network interface and an unknown mode before anything runs', async (t) => {
  const dir = scratch(t), source = join(dir, 'agy-hooks.json');
  // No binary at this path, so a refusal that stops working cannot launch the host's own agy.
  const harnessBin = join(dir, 'no-agy');
  writeFileSync(source, JSON.stringify(hqAgyFile()));
  await assert.rejects(runSelection({ harness: 'agy', settings: source, output: join(dir, 'net'), side: 'candidate', mode: 'interactive', harnessBin, network: () => ['lo', 'eth0'] }), /only loopback/);
  await assert.rejects(runSelection({ harness: 'agy', settings: source, output: join(dir, 'mode'), side: 'candidate', mode: 'headless', harnessBin, network: () => ['lo'] }), /--mode interactive or print/);
  await assert.rejects(runSelection({ harness: 'agy', settings: source, output: join(dir, 'side'), side: 'both', mode: 'interactive', harnessBin, network: () => ['lo'] }), /--side must be baseline or candidate/);
  assert.deepEqual(readdirSync(dir).sort(), ['agy-hooks.json']);
});
