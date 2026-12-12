import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { commandWords, deployedRelayBinding, parseRelayHookCommand } from '../../../scripts/hook-qualification/hook-settings.mjs';
import { shellQuote } from '../../../src/install/hooks.js';

const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const selection = join(root, 'scripts/hook-qualification/selection.mjs');
const childEnv = (home) => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
const scratch = (t) => { const dir = mkdtempSync(join(tmpdir(), 'relay-selection-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const writeJson = (file, value) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value, null, 2)); };
const invoke = (dir, args) => spawnSync(process.execPath, [selection, ...args], { encoding: 'utf8', env: childEnv(dir) });

test('a relay command under a path with an apostrophe parses to the words that were quoted', () => {
  // Break caught: the installer writes ' as '\'', and a reader that stops at the inner quote refuses the host's own wiring.
  const node = "/opt/o'brien ünï/bin/node", relay = "/home/o'brien/relay/bin/relay.js", config = "'quoted' name/subscribers.json";
  const command = `${shellQuote(node)} ${shellQuote(relay)} hook --harness claude-code --outer-ms 20000 --subscribers ${shellQuote(`/c/${config}`)} Stop`;
  assert.deepEqual(commandWords(command), [node, relay, 'hook', '--harness', 'claude-code', '--outer-ms', '20000', '--subscribers', `/c/${config}`, 'Stop']);
  assert.deepEqual(deployedRelayBinding({ Stop: [{ hooks: [{ type: 'command', command }] }] }, 'Stop'),
    { entry: relay, config: `/c/${config}`, outerMs: 20000, matcher: null, timeout: null, event: 'Stop' });
  assert.deepEqual(commandWords(`${shellQuote("'")} x`), ["'", 'x']);
  for (const unsupported of ["'unterminated", "'a'\\'b'", "a\\ b", "'a'b", "''", '"a"', 'a;b']) {
    assert.throws(() => commandWords(unsupported), /unsupported hook command syntax/, unsupported);
  }
});

test('a relay hook command parses loosely by flag, and strictly only in the installed form', () => {
  const words = ['/usr/bin/node', '/opt/relay/bin/relay.js', 'hook', '--harness', 'claude-code', '--outer-ms', '20000', '--subscribers', '/c/s.json', 'Stop'];
  const parts = { entry: '/opt/relay/bin/relay.js', harness: 'claude-code', outer: '20000', config: '/c/s.json', event: 'Stop' };
  assert.deepEqual(parseRelayHookCommand(words), parts);
  assert.deepEqual(parseRelayHookCommand(words, { strict: true }), parts);
  const reordered = [...words.slice(0, 3), ...words.slice(7, 9), ...words.slice(3, 7), 'Stop'];
  assert.deepEqual(parseRelayHookCommand(reordered), parts);
  assert.equal(parseRelayHookCommand(reordered, { strict: true }), null);
  assert.deepEqual(parseRelayHookCommand([...words.slice(0, 3), 'Stop']), { ...parts, harness: null, outer: null, config: null });
  const replaced = (index, value) => words.map((word, at) => at === index ? value : word);
  // A flag-shaped value: strict reads each value from its own position, never from a later search hit.
  const shifted = replaced(4, '--subscribers');
  assert.deepEqual(parseRelayHookCommand(shifted, { strict: true }), { ...parts, harness: '--subscribers' });
  for (const [index, value] of [[0, '/usr/bin/bun'], [1, '/opt/relay/bin/other.js'], [2, 'ask']]) {
    assert.equal(parseRelayHookCommand(replaced(index, value)), null, value);
  }
  for (const [name, invalid] of [['extra word', [...words, 'x']], ['missing word', words.slice(0, -1)], ['relative entry', replaced(1, 'bin/relay.js')],
    ['entry outside bin', replaced(1, '/opt/relay/relay.js')], ['harness flag', replaced(3, '--agent')], ['outer flag', replaced(5, '--inner-ms')],
    ['non-digit budget', replaced(6, '2e4')], ['config flag', replaced(7, '--config')], ['relative config', replaced(8, 's.json')]]) {
    assert.equal(parseRelayHookCommand(invalid, { strict: true }), null, name);
  }
});

test('prepare replaces every command while preserving groups, matchers and timeouts', (t) => {
  // Break caught: a recorder that drops matcher or timeout structure no longer tests the frozen selection.
  const dir = scratch(t);
  const settings = { model: 'not-loaded', hooks: {
    SessionStart: [{ matcher: 'startup|resume', hooks: [{ type: 'command', command: '/bin/one' }, { type: 'command', timeout: 600, command: "'/path with spaces/two' --flag" }] }],
    Stop: [{ hooks: [{ type: 'command', command: '/bin/three' }] }, { matcher: '*', hooks: [{ type: 'command', timeout: 5, command: '/bin/four' }] }],
  } };
  const source = join(dir, 'source.json');
  const before = JSON.stringify(settings, null, 2);
  writeFileSync(source, before);
  const runDir = join(dir, 'run');
  const result = invoke(dir, ['prepare', '--settings', source, '--output', runDir, '--side', 'baseline', '--sleep', '8']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(source, 'utf8'), before, 'the frozen input is not edited');
  const prepared = readJson(join(runDir, 'home/.claude/settings.json'));
  assert.deepEqual(Object.keys(prepared), ['hooks'], 'settings outside the hook table are not loaded into the scratch home');
  assert.equal(prepared.hooks.SessionStart[0].matcher, 'startup|resume');
  assert.equal(prepared.hooks.SessionStart[0].hooks[1].timeout, 600);
  assert.equal(prepared.hooks.Stop[1].matcher, '*');
  assert.equal(prepared.hooks.Stop[1].hooks[0].timeout, 5);
  const commands = [...prepared.hooks.SessionStart[0].hooks, ...prepared.hooks.Stop.flatMap((group) => group.hooks)].map((hook) => hook.command);
  assert.equal(commands.length, 4);
  for (const command of commands) {
    const words = commandWords(command);
    assert.equal(words[1].endsWith('selection.mjs'), true);
    assert.equal(words[2], 'record');
    assert.equal(words.at(-1), '8');
  }
  const expected = readJson(join(runDir, 'expected-entries.json'));
  assert.deepEqual(expected.SessionStart.map(({ index, matcher, timeout, command }) => ({ index, matcher, timeout, command })), [
    { index: 0, matcher: 'startup|resume', timeout: undefined, command: '/bin/one' },
    { index: 1, matcher: 'startup|resume', timeout: 600, command: "'/path with spaces/two' --flag" },
  ]);
  assert.deepEqual(expected.Stop.map(({ index, command }) => ({ index, command })), [
    { index: 0, command: '/bin/three' }, { index: 1, command: '/bin/four' },
  ]);
});

// Claude Code's debug log names a hook by its shell-quoted command words, as the recorder command is built.
const harnessHookLine = (event, index, sleep, outcome) =>
  `2026-12-02T02:01:58.357Z [DEBUG] Hooks: ${event} ['/usr/bin/node' '/checkout/selection.mjs' 'record' '/run' 'baseline' '${event}' '${index}' '${sleep}'] ${outcome}\n`;

function verdictRun(t, name, { sleep = 0, timeoutEvidence = true } = {}) {
  const dir = join(scratch(t), name);
  writeJson(join(dir, 'expected-entries.json'), {
    SessionStart: [{ index: 0, matcher: 'startup|resume', command: '/bin/start', timeout: null }],
    Stop: [
      { index: 0, command: '/bin/long', timeout: 600 },
      { index: 1, command: '/bin/default', timeout: null },
      { index: 2, command: '/bin/short', timeout: 5 },
    ],
  });
  const lines = [];
  let clock = 1760000000;
  const record = (event, index, what, turn) => {
    clock += 1;
    if (what === 'start') writeJson(join(dir, 'payloads', `${event}-${index}-${BigInt(clock) * 1000000000n}.json`), {
      cwd: '/work', hook_event_name: event, session_id: 's',
      ...(event === 'SessionStart' ? { source: turn === 0 ? 'startup' : 'resume', transcript_path: '/t', model: 'm' }
        : { stop_hook_active: false, background_tasks: [], session_crons: [] }),
    });
    lines.push(`baseline ${event} ${index} ${1000 + turn * 100 + index} ${what} ${clock}`);
  };
  for (let turn = 0; turn < 2; turn++) {
    record('SessionStart', 0, 'start', turn); record('SessionStart', 0, 'end', turn);
    for (const index of [0, 1, 2]) {
      record('Stop', index, 'start', turn);
      if (!sleep || index !== 2) record('Stop', index, 'end', turn);
    }
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'selection.log'), `${lines.join('\n')}\n`);
  if (sleep) {
    const debug = harnessHookLine('Stop', 2, sleep, timeoutEvidence ? 'timed out after 5000ms (5032ms)' : 'finished with status 0 (8031ms)');
    writeFileSync(join(dir, 'debug-1.log'), debug);
    writeFileSync(join(dir, 'debug-2.log'), debug);
  }
  return dir;
}

test('the selection verdict requires every expected entry on startup, resume and both turns', (t) => {
  // Break caught: agreement between two sessions can hide an entry omitted by both.
  const run = verdictRun(t, 'plain');
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /SessionStart .*PASS/);
  assert.match(result.stdout, /Stop .*PASS/);
  assert.match(result.stdout, /model/);
  const log = readFileSync(join(run, 'selection.log'), 'utf8').split('\n').filter((line) => !(line.startsWith('baseline Stop 1 ') && line.includes(' end ')));
  writeFileSync(join(run, 'selection.log'), log.join('\n'));
  const missing = invoke(dirname(run), ['verdict', run]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /Stop .*FAIL/);
});

test('the timing variant requires the configured short timeout to fire and long entries to finish', (t) => {
  // Break caught: a missing end log alone cannot prove the harness applied the 5 s timeout.
  const run = verdictRun(t, 'timing', { sleep: 8 });
  const result = invoke(dirname(run), ['verdict', '--sleep', '8', run]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /timed out after 5000ms/);
  const bad = verdictRun(t, 'timing-missing-evidence', { sleep: 8, timeoutEvidence: false });
  const refused = invoke(dirname(bad), ['verdict', '--sleep', '8', bad]);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /Stop .*FAIL/);
});

test('the selection verdict requires the resume matcher, not two startup payloads', (t) => {
  // Break caught: two first-turn invocations must not satisfy startup plus resume coverage.
  const run = verdictRun(t, 'missing-resume');
  for (const file of readdirSync(join(run, 'payloads')).filter((name) => name.startsWith('SessionStart-'))) {
    const path = join(run, 'payloads', file), value = readJson(path);
    value.source = 'startup';
    writeJson(path, value);
  }
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /SessionStart .*FAIL/);
});

test('the verdict rejects a payload whose PID is not in the recorder log', (t) => {
  // Break caught: counting unmatched payloads independently can credit a foreign invocation.
  const run = verdictRun(t, 'wrong-payload-pid');
  const files = readdirSync(join(run, 'payloads')).filter((name) => name.startsWith('Stop-0-')).sort();
  const latest = files.at(-1), source = join(run, 'payloads', latest);
  const stamp = BigInt(latest.match(/Stop-0-(\d+)\.json$/)[1]) / 1000000n;
  const wrong = join(run, 'payloads', `Stop-0-${stamp}-999999.json`);
  renameSync(source, wrong);
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Stop .*FAIL/);
});

test('the verdict rejects a malformed duplicate payload filename', (t) => {
  // Break caught: silently skipping SessionStart/Stop-looking files can hide duplicate evidence.
  const run = verdictRun(t, 'malformed-duplicate');
  const latest = readdirSync(join(run, 'payloads')).filter((name) => name.startsWith('Stop-0-')).sort().at(-1);
  writeJson(join(run, 'payloads', `${latest}.copy.json`), readJson(join(run, 'payloads', latest)));
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 1);
});

test('the verdict reserves PID-less filenames for the nanosecond archive format', (t) => {
  // Break caught: stripping a current PID suffix must not turn current evidence into an accepted archive.
  const run = verdictRun(t, 'pidless-current');
  const latest = readdirSync(join(run, 'payloads')).filter((name) => name.startsWith('Stop-0-')).sort().at(-1);
  const stamp = BigInt(latest.match(/Stop-0-(\d+)\.json$/)[1]) / 1000000n;
  renameSync(join(run, 'payloads', latest), join(run, 'payloads', `Stop-0-${stamp}.json`));
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 1);
});

test('the verdict rejects an archived payload timestamped after its recorder ended', (t) => {
  // Break caught: closest-in-time matching must not credit bytes written after the invocation completed.
  const run = verdictRun(t, 'post-end-payload');
  const latest = readdirSync(join(run, 'payloads')).filter((name) => name.startsWith('Stop-0-')).sort().at(-1);
  const stamp = BigInt(latest.match(/Stop-0-(\d+)\.json$/)[1]) + 1100000000n;
  renameSync(join(run, 'payloads', latest), join(run, 'payloads', `Stop-0-${stamp}.json`));
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 1);
});

test('the verdict rejects malformed payload names beyond the usual prefix', (t) => {
  // Break caught: an unrecognized evidence file must not disappear merely because its separator is malformed.
  const run = verdictRun(t, 'malformed-separator');
  writeJson(join(run, 'payloads', 'Stop.copy.json'), {});
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 1);
});

test('the verdict rejects mixed archive and current payload formats', (t) => {
  // Break caught: treating one PID-less current file as archived bypasses the current run's PID requirement.
  const run = verdictRun(t, 'mixed-formats');
  const latest = readdirSync(join(run, 'payloads')).filter((name) => name.startsWith('Stop-0-')).sort().at(-1);
  const stamp = BigInt(latest.match(/Stop-0-(\d+)\.json$/)[1]) / 1000000n;
  renameSync(join(run, 'payloads', latest), join(run, 'payloads', `Stop-0-${stamp}-1100.json`));
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 1);
});

test('the verdict rejects an invalid recorder timestamp', (t) => {
  // Break caught: NaN comparisons must not make a missing start timestamp satisfy a lower bound.
  const run = verdictRun(t, 'invalid-log-time');
  const logs = readFileSync(join(run, 'selection.log'), 'utf8').split('\n').map((line) => {
    if (!line.startsWith('baseline Stop 0 1100 start ')) return line;
    return line.split(' ').slice(0, -1).join(' ');
  });
  writeFileSync(join(run, 'selection.log'), logs.join('\n'));
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 1);
});

test('the verdict rejects an unexpected end-only index', (t) => {
  // Break caught: an end record outside the expected entry set must not be ignored merely because its start is absent.
  const run = verdictRun(t, 'unexpected-end');
  writeFileSync(join(run, 'selection.log'), 'baseline Stop 99 9999 end 1760000200\n', { flag: 'a' });
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 1);
});

test('the archive time window is exact to one nanosecond', (t) => {
  // Break caught: float rounding must not turn a one-nanosecond post-end payload into a boundary match.
  const boundaryRun = verdictRun(t, 'exact-end');
  const latest = readdirSync(join(boundaryRun, 'payloads')).filter((name) => name.startsWith('Stop-0-')).sort().at(-1);
  const stamp = BigInt(latest.match(/Stop-0-(\d+)\.json$/)[1]);
  renameSync(join(boundaryRun, 'payloads', latest), join(boundaryRun, 'payloads', `Stop-0-${stamp + 1000000000n}.json`));
  assert.equal(invoke(dirname(boundaryRun), ['verdict', boundaryRun]).status, 0);
  const pastRun = verdictRun(t, 'past-end');
  const pastLatest = readdirSync(join(pastRun, 'payloads')).filter((name) => name.startsWith('Stop-0-')).sort().at(-1);
  const pastStamp = BigInt(pastLatest.match(/Stop-0-(\d+)\.json$/)[1]);
  renameSync(join(pastRun, 'payloads', pastLatest), join(pastRun, 'payloads', `Stop-0-${pastStamp + 1000000001n}.json`));
  assert.equal(invoke(dirname(pastRun), ['verdict', pastRun]).status, 1);
});

test('the verdict rejects an interior blank recorder line', (t) => {
  // Break caught: filtering empty lines can hide malformed evidence instead of validating every record.
  const run = verdictRun(t, 'blank-log-line');
  const logs = readFileSync(join(run, 'selection.log'), 'utf8').split('\n');
  logs.splice(1, 0, '');
  writeFileSync(join(run, 'selection.log'), logs.join('\n'));
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 1);
});

test('fractional timeout boundaries are exact to one nanosecond', (t) => {
  // Break caught: rounding to whole milliseconds must not move the configured 5.0005-second timeout.
  const runWithOffset = (name, offset) => {
    const run = verdictRun(t, name, { sleep: 8 });
    const expected = readJson(join(run, 'expected-entries.json'));
    expected.Stop[2].timeout = 5.0005;
    writeJson(join(run, 'expected-entries.json'), expected);
    for (const file of ['debug-1.log', 'debug-2.log']) writeFileSync(join(run, file), harnessHookLine('Stop', 2, 8, 'timed out after 5000.5ms (5032ms)'));
    const latest = readdirSync(join(run, 'payloads')).filter((name) => name.startsWith('Stop-2-')).sort().at(-1);
    const stamp = BigInt(latest.match(/Stop-2-(\d+)\.json$/)[1]) + offset;
    renameSync(join(run, 'payloads', latest), join(run, 'payloads', `Stop-2-${stamp}.json`));
    return invoke(dirname(run), ['verdict', '--sleep', '8', run]);
  };
  assert.equal(runWithOffset('exact-timeout', 5000500000n).status, 0);
  assert.equal(runWithOffset('past-timeout', 5000500001n).status, 1);
});

test('scientific and sub-nanosecond timeout values have integer cutoffs', (t) => {
  // Break caught: exponent notation and fractional nanoseconds must not make valid timeout payloads unmatchable.
  const verify = (name, timeout, debugMs, offset, expectedStatus) => {
    const run = verdictRun(t, name, { sleep: 8 });
    const expected = readJson(join(run, 'expected-entries.json'));
    expected.Stop[2].timeout = timeout;
    writeJson(join(run, 'expected-entries.json'), expected);
    for (const file of ['debug-1.log', 'debug-2.log']) writeFileSync(join(run, file), harnessHookLine('Stop', 2, 8, `timed out after ${debugMs}ms (5032ms)`));
    const latest = readdirSync(join(run, 'payloads')).filter((name) => name.startsWith('Stop-2-')).sort().at(-1);
    const stamp = BigInt(latest.match(/Stop-2-(\d+)\.json$/)[1]) + offset;
    renameSync(join(run, 'payloads', latest), join(run, 'payloads', `Stop-2-${stamp}.json`));
    const result = invoke(dirname(run), ['verdict', '--sleep', '8', run]);
    assert.equal(result.status, expectedStatus, result.stderr || result.stdout);
  };
  verify('exponent-timeout-exact', 1e-7, '0.0001', 100n, 0);
  verify('exponent-timeout-past', 1e-7, '0.0001', 101n, 1);
  verify('fractional-nanosecond-exact', 5.0000000001, '5000.0000001', 5000000000n, 0);
  verify('fractional-nanosecond-past', 5.0000000001, '5000.0000001', 5000000001n, 1);
});

test('the verdict uses recorder-log order rather than payload mtimes', (t) => {
  // Break caught: archive metadata must not change which Stop belongs to startup or resume.
  const run = verdictRun(t, 'equal-mtimes');
  for (const file of readdirSync(join(run, 'payloads'))) utimesSync(join(run, 'payloads', file), 1000000000, 1000000000);
  const result = invoke(dirname(run), ['verdict', run]);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('the timing verdict needs the short-timeout diagnostic in each turn log', (t) => {
  // Break caught: two diagnostics from turn one do not establish the timeout on the resumed turn.
  const run = verdictRun(t, 'timeout-one-turn', { sleep: 8 });
  const debug = readFileSync(join(run, 'debug-1.log'), 'utf8');
  writeFileSync(join(run, 'debug-1.log'), debug.repeat(2));
  writeFileSync(join(run, 'debug-2.log'), '');
  const result = invoke(dirname(run), ['verdict', '--sleep', '8', run]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Stop .*FAIL/);
});

const entry = (index, command, timeout) => ({ index, command, timeout });
function mappingRun(t, name, entries) {
  const dir = join(scratch(t), name);
  writeJson(join(dir, 'expected-entries.json'), { SessionStart: entries.map((e) => ({ ...e, matcher: 'startup|resume' })), Stop: entries });
  return dir;
}

test('the manifest mapping accounts for split baseline branches and candidate retained branches', (t) => {
  // Break caught: comparing mode totals alone misses a lost claude-sessionstart split or a retained native hook.
  const relay = "'/usr/bin/node' '/opt/relay/bin/relay.js' hook --harness claude-code --outer-ms 600000 --subscribers '/tmp/c.json' SessionStart";
  const baseline = mappingRun(t, 'baseline', [entry(0, '~/ops/claude-sessionstart'), entry(1, '~/lore/claude-profile'), entry(2, '~/ops/capture-notice'), entry(3, relay, 600)]);
  const candidate = mappingRun(t, 'candidate', [entry(0, relay, 600)]);
  const manifest = join(dirname(baseline), 'manifest.json');
  const manifestValue = { manifests: [{ event: 'SessionStart', branches: [
    ...['claude-sessionstart.halt', 'claude-sessionstart.stale', 'claude-sessionstart.index-repair'].map((name) => ({ name, role: 'native', migrates: true })),
    { name: 'claude-profile', role: 'native', migrates: true }, { name: 'capture-notice', role: 'native', migrates: true },
    { name: 'deployed-relay', role: 'deployed-relay' },
  ], replacementMap: [
    ...['claude-sessionstart.halt', 'claude-sessionstart.stale', 'claude-sessionstart.index-repair', 'claude-profile', 'capture-notice'].map((name) => ({ baseline: name, invocation: name, candidate: `candidate:${name}` })),
    { baseline: 'deployed-relay:familiar', invocation: 'familiar', candidate: 'candidate:familiar' },
  ] }] };
  writeJson(manifest, manifestValue);
  const args = ['map', manifest, baseline, candidate, 'SessionStart'];
  const result = invoke(dirname(baseline), args);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /claude-sessionstart\.halt,claude-sessionstart\.stale,claude-sessionstart\.index-repair/);
  manifestValue.manifests[0].branches.splice(1, 1);
  writeJson(manifest, manifestValue);
  assert.equal(invoke(dirname(baseline), args).status, 1);

  const stopRelay = relay.replace('SessionStart', 'Stop');
  const baseStop = mappingRun(t, 'base-stop', [entry(0, '~/ops/claim-guard'), entry(1, '~/.local/bin/harness-state-refresh'), entry(2, stopRelay, 600), entry(3, '~/hq/turn-pause', 5)]);
  const candStop = mappingRun(t, 'cand-stop', [entry(0, stopRelay, 600), entry(1, '~/hq/turn-pause', 5)]);
  const stopManifest = join(dirname(baseStop), 'stop.json');
  writeJson(stopManifest, { manifests: [{ event: 'Stop', branches: [
    { name: 'claim-guard', role: 'native', migrates: true }, { name: 'harness-state-refresh', role: 'native', migrates: true },
    { name: 'deployed-relay', role: 'deployed-relay' }, { name: 'turn-pause', role: 'native', migrates: false },
  ] }] });
  assert.equal(invoke(dirname(baseStop), ['map', stopManifest, baseStop, candStop, 'Stop']).status, 0);
  const candidateEntries = readJson(join(candStop, 'expected-entries.json'));
  candidateEntries.Stop[1].timeout = 600;
  writeJson(join(candStop, 'expected-entries.json'), candidateEntries);
  assert.equal(invoke(dirname(baseStop), ['map', stopManifest, baseStop, candStop, 'Stop']).status, 1,
    'a retained hook must retain its original timeout as well as its basename');
});

test('the mapping reports a declared candidate-only guard inside the candidate relay and refuses an invalid one', (t) => {
  // The addressed guard runs inside the candidate relay's own entry: the settings entries map as before.
  const relay = "'/usr/bin/node' '/opt/relay/bin/relay.js' hook --harness claude-code --outer-ms 600000 --subscribers '/tmp/c.json' Stop";
  const baseline = mappingRun(t, 'base-stop', [entry(0, '~/ops/claim-guard'), entry(1, '~/.local/bin/harness-state-refresh'), entry(2, relay, 600), entry(3, '~/hq/turn-pause', 5)]);
  const candidate = mappingRun(t, 'cand-stop', [entry(0, relay, 600), entry(1, '~/hq/turn-pause', 5)]);
  const manifest = join(dirname(baseline), 'stop.json');
  const route = { harness: 'claude-code', event: 'Stop', baselineKind: 'deployed-relay-plus-native', candidateOnly: 'candidate:addressed-delivery', branches: [
    { name: 'claim-guard', role: 'native', migrates: true }, { name: 'harness-state-refresh', role: 'native', migrates: true },
    { name: 'deployed-relay', role: 'deployed-relay' }, { name: 'turn-pause', role: 'native', migrates: false },
  ], replacementMap: [
    { invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' },
    { invocation: 'claim-guard', baseline: 'claim-guard', candidate: 'candidate:tasks-claim-guard' },
    { invocation: 'harness-state-refresh', baseline: 'harness-state-refresh', candidate: 'candidate:harness-state-refresh' }] };
  writeJson(manifest, { manifests: [route] });
  const args = ['map', manifest, baseline, candidate, 'Stop'];
  const passed = invoke(dirname(baseline), args);
  assert.equal(passed.status, 0, passed.stderr || passed.stdout);
  assert.match(passed.stdout, /Stop candidate-only: candidate:addressed-delivery inside the candidate relay/);
  for (const bad of [{ candidateOnly: 'candidate:familiar' }, { baselineKind: 'native-only' },
    { replacementMap: [...route.replacementMap, { invocation: 'addressed', baseline: 'turn-pause', candidate: 'candidate:addressed-delivery' }] }]) {
    writeJson(manifest, { manifests: [{ ...route, ...bad }] });
    const refused = invoke(dirname(baseline), args);
    assert.equal(refused.status, 2, JSON.stringify(bad));
    assert.match(refused.stderr, /candidateOnly|candidate-only/);
  }
});

// Route verdicts and per-case mapping for the six other routes, driven through the real recorder by a
// stand-in harness that selects hooks by matcher.
const { fireHooks } = await import('../../fixtures/hook-harness.mjs');
const { SIX_ROUTES, livePayloads, relayHook, sixRouteManifestSet, sixRouteSettings } = await import('../../fixtures/six-routes.mjs');

function routeRun(t, { side = 'baseline', mode = 'interactive', version = '2.1.335', cases = null, ignoreMatchers = false } = {}) {
  const dir = scratch(t), source = join(dir, 'settings.json'), runDir = join(dir, `${side}-run`);
  writeFileSync(source, JSON.stringify(sixRouteSettings()));
  const prepared = invoke(dir, ['prepare', '--settings', source, '--output', runDir, '--side', side]);
  assert.equal(prepared.status, 0, prepared.stderr);
  writeJson(join(runDir, 'probe.json'), { side, sleep: 0, mode, program: 'routes' });
  writeFileSync(join(runDir, 'claude-version.txt'), `${version} (Claude Code)\n`);
  const live = livePayloads(join(runDir, 'work'));
  for (const name of cases ?? Object.keys(live)) fireHooks(join(runDir, 'home/.claude/settings.json'), live[name], { ignoreMatchers });
  return runDir;
}
const routeVerdict = (runDir, route, extra = []) => invoke(dirname(runDir), ['verdict', '--route', route, '--version', '2.1.335', '--mode', 'interactive', ...extra, runDir]);

test('the route verdict passes every matcher case of the six routes, ask hook included', (t) => {
  // Break caught: a verdict limited to SessionStart and Stop leaves these routes' selection unestablished.
  const run = routeRun(t);
  for (const route of SIX_ROUTES) {
    const result = routeVerdict(run, route);
    assert.equal(result.status, 0, `${route}: ${result.stderr || result.stdout}`);
    assert.match(result.stdout, /ALL PASS/);
  }
  const pre = routeVerdict(run, 'PreToolUse').stdout;
  assert.match(pre, /tool_name=AskUserQuestion expected \[0,1,2\] fired \{"0":1,"1":1,"2":1\} case AskUserQuestion PASS/);
  assert.match(pre, /tool_name=Bash expected \[0,1\] fired \{"0":1,"1":1,"2":0\} case other PASS/);
  assert.match(routeVerdict(run, 'Notification:idle_prompt').stdout, /notification_type=permission_prompt .*\(outside the route\) PASS/);
});

test('the route verdict leaves a case that was not shown unestablished', (t) => {
  // Break caught: a run that never elicited AskUserQuestion or idle_prompt must not pass those cases.
  const run = routeRun(t, { cases: ['prompt', 'bash', 'permission', 'failure', 'end'] });
  const pre = routeVerdict(run, 'PreToolUse');
  assert.equal(pre.status, 1);
  assert.match(pre.stdout, /case AskUserQuestion: not shown FAIL/);
  assert.match(pre.stdout, /case other: 1 invocations PASS/);
  assert.equal(routeVerdict(run, 'Notification:idle_prompt').status, 1);
  assert.equal(routeVerdict(run, 'Notification:permission_prompt').status, 0);
});

test('a case the mode cannot show is excused only by name, and the report lists the cases shown', async (t) => {
  // Break caught: the contract probe must record AskUserQuestion not-applicable in print mode without passing an unshown case it did not name.
  const run = routeRun(t, { mode: 'print', cases: ['prompt', 'bash', 'failure', 'end'] });
  const { judgeRoute } = await import(pathToFileURL(selection).href);
  const excused = judgeRoute([run], { route: 'PreToolUse', version: '2.1.335', mode: 'print', notApplicable: ['AskUserQuestion'] });
  assert.equal(excused.ok, true, excused.reports[0].checks.join(' | '));
  assert.deepEqual(excused.reports[0].cases, ['other']);
  assert.ok(excused.reports[0].checks.includes('case AskUserQuestion: not applicable in print mode'));
  const named = judgeRoute([run], { route: 'PreToolUse', version: '2.1.335', mode: 'print' });
  assert.equal(named.ok, false);
  assert.ok(named.reports[0].checks.includes('case AskUserQuestion: not shown FAIL'));
});

test('the route verdict fails an entry fired for another matcher\'s invocation', (t) => {
  // Break caught: counting only the route's own case misses a hook the harness selects for the other matcher.
  const run = routeRun(t, { ignoreMatchers: true });
  for (const route of ['PreToolUse', 'Notification:idle_prompt', 'Notification:permission_prompt']) {
    const result = routeVerdict(run, route);
    assert.equal(result.status, 1, route);
  }
  assert.match(routeVerdict(run, 'PreToolUse').stdout, /tool_name=Bash expected \[0,1\] fired \{"0":1,"1":1,"2":1\} case other FAIL/);
  assert.equal(routeVerdict(run, 'StopFailure').status, 0, 'an event without matchers is unaffected');
});

test('the route verdict fails a missing entry, another version and another mode', (t) => {
  // Break caught: per-version and per-mode evidence must come from a run at that version and mode.
  const run = routeRun(t);
  assert.equal(routeVerdict(run, 'UserPromptSubmit', ['--version', '2.1.334']).status, 1);
  const print = invoke(dirname(run), ['verdict', '--route', 'UserPromptSubmit', '--version', '2.1.335', '--mode', 'print', run]);
  assert.equal(print.status, 1);
  assert.match(print.stdout, /session mode interactive \(expected print\) FAIL/);
  const log = readFileSync(join(run, 'selection.log'), 'utf8').split('\n').filter((line) => !line.startsWith('baseline UserPromptSubmit 1 '));
  writeFileSync(join(run, 'selection.log'), log.join('\n'));
  const missing = routeVerdict(run, 'UserPromptSubmit');
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /payload has no recorder start FAIL/);
  assert.match(missing.stdout, /event=\* expected \[0,1\] fired \{"0":1,"1":0\}/);
});

test('the route timing verdict needs the short timeout logged for every timed-out invocation', (t) => {
  // Break caught: a missing end record alone does not prove the harness applied turn-pause's 5 s timeout.
  const run = routeRun(t, { cases: ['end'] });
  const log = readFileSync(join(run, 'selection.log'), 'utf8').split('\n').filter((line) => !(line.startsWith('baseline SessionEnd 1 ') && line.includes(' end ')));
  writeFileSync(join(run, 'selection.log'), log.join('\n'));
  const refused = routeVerdict(run, 'SessionEnd', ['--sleep', '8']);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /SessionEnd 1 timed out 0 of 1 times/);
  writeFileSync(join(run, 'debug-1.log'), `[DEBUG] Hooks: SessionEnd ['/usr/bin/node' '/x/selection.mjs' 'record' '/run' 'baseline' 'SessionEnd' '1' '8'] timed out after 5000ms (5012ms)\n`);
  const passed = routeVerdict(run, 'SessionEnd', ['--sleep', '8']);
  assert.equal(passed.status, 0, passed.stdout);
  assert.match(passed.stdout, /SessionEnd 1 timed out after 5000ms/);
});

test('the per-case mapping accounts for each route\'s timed branches and keeps the ask hook distinct', (t) => {
  // Break caught: naming the ask hook `relay` or ignoring matcher cases credits an untimed hook to the binding.
  const baseline = routeRun(t, { cases: [] }), candidate = routeRun(t, { side: 'candidate', cases: [] });
  const manifest = join(dirname(baseline), 'six-manifest.json');
  const set = sixRouteManifestSet();
  writeJson(manifest, set);
  for (const route of SIX_ROUTES.filter((item) => item !== 'PreToolUse')) {
    const result = invoke(dirname(baseline), ['map', manifest, baseline, candidate, route]);
    assert.equal(result.status, 0, `${route}: ${result.stderr || result.stdout}`);
  }
  const pre = invoke(dirname(baseline), ['map', manifest, baseline, candidate, 'PreToolUse']);
  assert.equal(pre.status, 1);
  assert.match(pre.stdout, /PreToolUse \[other\] baseline: .* -> branches relay=deployed-relay turn-pause=turn-pause PASS/);
  assert.match(pre.stdout, /PreToolUse \[AskUserQuestion\] baseline: .*"name":"relay-ask".* FAIL/);
  assert.match(pre.stdout, /SOME FAIL/);
  const idle = invoke(dirname(baseline), ['map', manifest, baseline, candidate, 'Notification:idle_prompt']).stdout;
  assert.match(idle, /\[idle_prompt\] baseline: entries \[\{"name":"relay","timeout":600,"matcher":"idle_prompt"/);
  set.manifests[0].branches = set.manifests[0].branches.filter((branch) => branch.name !== 'turn-pause');
  writeJson(manifest, set);
  const lost = invoke(dirname(baseline), ['map', manifest, baseline, candidate, 'UserPromptSubmit']);
  assert.equal(lost.status, 1, 'a selected native entry with no timed branch fails');
});

test('cases come from the route\'s own binding, and another route\'s relay hook never stands in for it', (t) => {
  // Break caught: an unrelated matcher must not demand a case the binding never runs in, and a candidate
  // that files another route key's relay command under this matcher must not pass as the binding.
  const dir = scratch(t);
  const settings = sixRouteSettings();
  settings.hooks.SessionStart.push({ matcher: 'compact', hooks: [{ type: 'command', command: '/bin/compact-only' }] });
  const source = join(dir, 'settings.json');
  writeFileSync(source, JSON.stringify(settings));
  const run = join(dir, 'run');
  assert.equal(invoke(dir, ['prepare', '--settings', source, '--output', run, '--side', 'baseline']).status, 0);
  writeJson(join(run, 'probe.json'), { side: 'baseline', sleep: 0, mode: 'interactive', program: 'routes' });
  writeFileSync(join(run, 'claude-version.txt'), '2.1.335 (Claude Code)\n');
  const live = livePayloads(join(run, 'work'));
  for (const source of ['startup', 'resume', 'compact']) fireHooks(join(run, 'home/.claude/settings.json'), { ...live.prompt, hook_event_name: 'SessionStart', source });
  const verdict = routeVerdict(run, 'SessionStart');
  assert.equal(verdict.status, 0, verdict.stdout);
  assert.doesNotMatch(verdict.stdout, /case compact/);
  assert.match(verdict.stdout, /source=compact expected \[1\] .*\(outside the route\) PASS/);

  const baseline = routeRun(t, { cases: [] });
  const swapped = sixRouteSettings();
  swapped.hooks.Notification = [{ matcher: 'idle_prompt', hooks: [{ type: 'command', timeout: 600, command: relayHook('Notification:permission_prompt') }] }];
  const swappedSource = join(dir, 'swapped.json'), candidate = join(dir, 'candidate-run');
  writeFileSync(swappedSource, JSON.stringify(swapped));
  assert.equal(invoke(dir, ['prepare', '--settings', swappedSource, '--output', candidate, '--side', 'candidate']).status, 0);
  const manifest = join(dir, 'six-manifest.json');
  writeJson(manifest, sixRouteManifestSet());
  const mapped = invoke(dir, ['map', manifest, baseline, candidate, 'Notification:idle_prompt']);
  assert.equal(mapped.status, 1, mapped.stdout);
  assert.match(mapped.stdout, /"name":"relay-hook:Notification:permission_prompt"/);
});

test('the routes program asks for a Bash command that needs approval, not a read-only one the harness auto-allows', async () => {
  // Claude Code 2.1.335 ran `true` without a permission dialog, so the interactive driver never saw
  // permission_prompt; a file write always asks in default permission mode.
  const { PROGRAMS } = await import('../../../scripts/hook-qualification/selection.mjs');
  const bash = PROGRAMS.routes.replies.find((reply) => reply.tool === 'Bash');
  assert.match(bash.input.command, /^touch selection-probe-[a-z]+\.txt$/);
});

const CODEX_ROUTES = ['SessionStart', 'SubagentStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Stop', 'SubagentStop', 'SessionEnd'];
const codexRelayHook = (route, outerMs = 600000) =>
  `'/usr/bin/node' '/opt/relay/v0.11.0/node_modules/relay/bin/relay.js' hook --harness codex --outer-ms ${outerMs} --subscribers '/cfg/relay/subscribers.json' ${route}`;

function codexSettings() {
  return { hooks: {
    SessionStart: [{ hooks: [{ type: 'command', timeout: 600, command: codexRelayHook('SessionStart') }] }],
    SubagentStart: [{ hooks: [{ type: 'command', timeout: 600, command: codexRelayHook('SubagentStart') }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', timeout: 600, command: codexRelayHook('UserPromptSubmit') }] }],
    PreToolUse: [
      { matcher: '*', hooks: [{ type: 'command', timeout: 600, command: codexRelayHook('PreToolUse') }] },
      { matcher: 'Bash', hooks: [{ type: 'command', timeout: 5, command: '/usr/local/bin/codex-bash-only' }] },
    ],
    PermissionRequest: [{ hooks: [{ type: 'command', timeout: 600, command: codexRelayHook('PermissionRequest') }] }],
    Stop: [{ hooks: [{ type: 'command', timeout: 600, command: codexRelayHook('Stop') }] }],
    SubagentStop: [{ hooks: [{ type: 'command', timeout: 600, command: codexRelayHook('SubagentStop') }] }],
    SessionEnd: [{ hooks: [{ type: 'command', timeout: 3, command: codexRelayHook('SessionEnd', 3000) }] }],
  } };
}

function codexLivePayloads(cwd) {
  const common = { session_id: 'codex-thread-1', transcript_path: '/home/u/.codex/sessions/rollout.jsonl', cwd };
  return {
    start: { ...common, hook_event_name: 'SessionStart', source: 'startup', model: 'mock-model' },
    prompt: { ...common, hook_event_name: 'UserPromptSubmit', prompt: 'selection routes: run the command' },
    bash: { ...common, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'call_1', tool_input: { command: 'touch selection-probe-routes.txt' } },
    permission: { ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'touch selection-probe-routes.txt' } },
    stop: { ...common, hook_event_name: 'Stop', stop_hook_active: false },
    spawnTool: { ...common, hook_event_name: 'PreToolUse', tool_name: 'spawn_agent', tool_use_id: 'call_2', tool_input: { message: 'CHILD-TASK' } },
    subagentStart: { ...common, hook_event_name: 'SubagentStart', agent_id: 'worker-1', agent_type: 'default' },
    subagentStop: { ...common, hook_event_name: 'SubagentStop', agent_id: 'worker-1', agent_type: 'default', stop_hook_active: false },
    end: { session_id: 'codex-thread-1', cwd, hook_event_name: 'SessionEnd' },
  };
}

function codexRouteRun(t, { side = 'candidate', version = '0.174.0', cases = null, ignoreMatchers = false } = {}) {
  const dir = scratch(t), source = join(dir, 'hooks.json'), runDir = join(dir, `${side}-codex`);
  writeFileSync(source, JSON.stringify(codexSettings()));
  const prepared = invoke(dir, ['prepare', '--harness', 'codex', '--settings', source, '--output', runDir, '--side', side]);
  assert.equal(prepared.status, 0, prepared.stderr);
  writeJson(join(runDir, 'probe.json'), { harness: 'codex', side, sleep: 0, mode: 'interactive', program: 'routes' });
  writeFileSync(join(runDir, 'codex-version.txt'), `codex-cli ${version}\n`);
  const live = codexLivePayloads(join(runDir, 'work'));
  for (const name of cases ?? Object.keys(live)) fireHooks(join(runDir, 'home/.codex/hooks.json'), live[name], { ignoreMatchers });
  return runDir;
}

test('codex selection prepares hooks.json and passes all eight installer routes with matching and non-matching PreToolUse cases', (t) => {
  // Break caught: Codex SessionEnd lacks reason and codex --version prefixes codex-cli; PreToolUse matchers must prove both matching and non-matching tool names.
  const run = codexRouteRun(t);
  assert.deepEqual(Object.keys(readJson(join(run, 'home/.codex/hooks.json'))), ['hooks']);
  for (const route of CODEX_ROUTES) {
    const result = invoke(dirname(run), ['verdict', '--harness', 'codex', '--route', route, '--version', '0.174.0', '--mode', 'interactive', run]);
    assert.equal(result.status, 0, `${route}: ${result.stderr || result.stdout}`);
    assert.match(result.stdout, /ALL PASS/);
  }
  const pre = invoke(dirname(run), ['verdict', '--route', 'PreToolUse', '--version', '0.174.0', '--mode', 'interactive', run]).stdout;
  assert.match(pre, /tool_name=Bash expected \[0,1\] fired \{"0":1,"1":1\} case Bash PASS/);
  assert.match(pre, /tool_name=spawn_agent expected \[0\] fired \{"0":1,"1":0\} case other PASS/);
});

test('codex selection fails drift when a matcher entry fires on a non-matching tool, and leaves unshown cases unestablished', (t) => {
  // Break caught: firing the Bash-only hook on spawn_agent must fail selection, and omitting spawn_agent must leave case other unshown.
  const drifted = codexRouteRun(t, { ignoreMatchers: true });
  const bad = invoke(dirname(drifted), ['verdict', '--harness', 'codex', '--route', 'PreToolUse', '--version', '0.174.0', '--mode', 'interactive', drifted]);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /tool_name=spawn_agent expected \[0\] fired \{"0":1,"1":1\} case other FAIL/);

  const partial = codexRouteRun(t, { cases: ['start', 'prompt', 'bash', 'permission', 'stop', 'end'] });
  const unshown = invoke(dirname(partial), ['verdict', '--harness', 'codex', '--route', 'PreToolUse', '--version', '0.174.0', '--mode', 'interactive', partial]);
  assert.equal(unshown.status, 1);
  assert.match(unshown.stdout, /case Bash: 1 invocations PASS/);
  assert.match(unshown.stdout, /case other: not shown FAIL/);
  assert.equal(invoke(dirname(partial), ['verdict', '--harness', 'codex', '--route', 'SubagentStop', '--version', '0.174.0', '--mode', 'interactive', partial]).status, 1);
  assert.equal(invoke(dirname(partial), ['verdict', '--harness', 'codex', '--route', 'Stop', '--version', '0.174.0', '--mode', 'interactive', partial]).status, 0);
});

test('codex selection rejects mismatched harness bindings, another session mode and wrong version', (t) => {
  // Break caught: an interactive run must never stand as print-mode evidence now that Codex print is probed.
  const run = codexRouteRun(t);
  assert.equal(invoke(dirname(run), ['verdict', '--harness', 'codex', '--route', 'Stop', '--version', '0.173.0', '--mode', 'interactive', run]).status, 1);
  const print = invoke(dirname(run), ['verdict', '--harness', 'codex', '--route', 'Stop', '--version', '0.174.0', '--mode', 'print', run]);
  assert.equal(print.status, 1);
  assert.match(print.stdout, /session mode interactive \(expected print\) FAIL/);
  const wrongHarness = invoke(dirname(run), ['verdict', '--harness', 'claude-code', '--route', 'Stop', '--version', '0.174.0', '--mode', 'interactive', run]);
  assert.equal(wrongHarness.status, 1);
  assert.match(wrongHarness.stdout, /harness codex \(expected claude-code\) FAIL/);
});
