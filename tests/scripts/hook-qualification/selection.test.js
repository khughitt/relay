import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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
  writeJson(join(dir, 'probe.json'), {});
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

test('a run\'s recorded version is the dotted number the contract pin uses, for every harness', async (t) => {
  // Break caught: a pre-release suffix kept by one reader and dropped by the pin makes the route another version.
  const { recordedVersion } = await import(pathToFileURL(selection).href);
  const dir = scratch(t);
  for (const [harness, file, text, version] of [
    ['claude-code', 'claude-version.txt', '2.1.360-rc.1 (Claude Code)\n', '2.1.360'], ['codex', 'codex-version.txt', 'codex-cli 0.178.0-alpha.1\n', '0.178.0'],
  ]) {
    writeFileSync(join(dir, file), text);
    assert.equal(recordedVersion(dir, harness), version);
    writeFileSync(join(dir, file), 'development build\n');
    assert.throws(() => recordedVersion(dir, harness), new RegExp(`${file} holds no version`));
  }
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
  // A manifest that times the AskUserQuestion case keeps the ask hook as a branch of its own, and the pair covers the route.
  const base = set.manifests.find((item) => item.event === 'PreToolUse');
  const asked = { ...base, case: 'AskUserQuestion', branches: [...base.branches, { name: 'ask', role: 'native', migrates: false, settingsEntry: 'relay-ask' }] };
  const mapped = (...cases) => { writeJson(manifest, { ...set, manifests: cases }); return invoke(dirname(baseline), ['map', manifest, baseline, candidate, 'PreToolUse']); };
  const both = mapped(base, asked);
  assert.equal(both.status, 0, both.stderr || both.stdout);
  assert.match(both.stdout, /PreToolUse \[AskUserQuestion\] baseline: .* relay-ask=ask PASS/);
  const alone = mapped(asked);
  assert.equal(alone.status, 2);
  assert.match(alone.stderr, /no PreToolUse manifest times case other/);
  // Break caught: a Codex manifest in the same set would account for the Claude Code case nobody timed.
  const codex = { ...base, harness: 'codex' };
  assert.match(mapped(asked, codex).stderr, /no PreToolUse manifest times case other/);
  assert.match(mapped(codex).stderr, /no claude-code PreToolUse manifest/);
  assert.equal(mapped(base, asked, { ...codex, candidateOnly: 'candidate:addressed-context' }).status, 0, "another harness's addition is not this route's");
  assert.match(mapped(base, { ...asked, candidateOnly: 'candidate:addressed-context' }).stderr, /declare different candidate-only invocations/);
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

// ---- agy: the recorder rewrite of hq's file, the per-conversation verdict and the conversation driver ----

const { agyGroup } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/agy-hooks.mjs')).href);
const { selectionFinding } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/contract/cells.mjs')).href);
const { CONVERSATION_A, CONVERSATION_B, agyPayload, driveAgyRun, hqAgyFile } = await import('../../fixtures/agy-selection.mjs');
const selectionModule = () => import(pathToFileURL(selection).href);
const { planHooks } = await import(pathToFileURL(join(root, 'src/install/hooks.js')).href);
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A prepared agy selection run from an hq-shaped file. @param {any} t @param {any} [file] */
async function agyPrepared(t, file = hqAgyFile()) {
  const { prepareSelection } = await selectionModule();
  const dir = scratch(t), source = join(dir, 'agy-hooks.json'), runDir = join(dir, 'agy-run');
  writeFileSync(source, `${JSON.stringify(file, null, 2)}\n`);
  prepareSelection({ settings: source, output: runDir, side: 'candidate', harness: 'agy', planHooks, relayBin: join(root, 'bin/relay.js') });
  return { dir, source, runDir };
}

/** Judges both routes of an agy run against the driver's recorded conversations. @param {string} runDir */
async function judgeAgy(runDir) {
  const { judgeAgySelection, agyConversations } = await selectionModule();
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
  const { prepareSelection } = await selectionModule();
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
  const { judgeAgySelection, agyConversations } = await selectionModule();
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
  const { judgeRoute } = await selectionModule();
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
  const { recordedVersion, recordedBinary } = await selectionModule();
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
  const { runSelection, recordedBinary } = await selectionModule();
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

test('a fake agy selection run refuses a visible network interface and a non-interactive mode before anything runs', async (t) => {
  const { runSelection } = await selectionModule();
  const dir = scratch(t), source = join(dir, 'agy-hooks.json');
  writeFileSync(source, JSON.stringify(hqAgyFile()));
  await assert.rejects(runSelection({ harness: 'agy', settings: source, output: join(dir, 'net'), side: 'candidate', mode: 'interactive', network: () => ['lo', 'eth0'] }), /only loopback/);
  await assert.rejects(runSelection({ harness: 'agy', settings: source, output: join(dir, 'print'), side: 'candidate', mode: 'print', network: () => ['lo'] }), /interactive/);
  assert.deepEqual(readdirSync(dir).sort(), ['agy-hooks.json']);
});

// ---- Claude Code SessionStart:clear qualification (relay-a4e976) ----

const widenedSessionStartSettings = () => ({ hooks: {
  SessionStart: [
    { matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', timeout: 5, command: 'lore hook checkout-rules' }] },
    { matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 5, command: 'tasks notices --pretty' }] },
    { matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 600, command: relayHook('SessionStart') }] },
    { matcher: 'compact', hooks: [{ type: 'command', timeout: 5, command: "/usr/bin/env -u CLAUDE_ENV_FILE 'PATH=/home/u/.local/bin:/usr/bin:/bin' /usr/bin/python3 ~/lore/hooks/claude-profile" }] },
  ],
  Stop: [{ hooks: [{ type: 'command', timeout: 600, command: relayHook('Stop') }] }],
} });

function clearSelectionRun(t, name, { mode = 'interactive', version = '2.1.355', events = null, ignoreMatchers = false } = {}) {
  const dir = join(scratch(t), name), source = join(dir, 'settings.json'), runDir = join(dir, 'run');
  mkdirSync(dir, { recursive: true });
  writeFileSync(source, JSON.stringify(widenedSessionStartSettings()));
  const prepared = invoke(dir, ['prepare', '--settings', source, '--output', runDir, '--side', 'candidate']);
  assert.equal(prepared.status, 0, prepared.stderr);
  writeJson(join(runDir, 'probe.json'), { side: 'candidate', sleep: 0, mode, program: 'default', ...(mode === 'interactive' ? { clear: true } : {}) });
  writeFileSync(join(runDir, 'claude-version.txt'), `${version} (Claude Code)\n`);
  const cwd = join(runDir, 'work');
  const s1 = '11111111-1111-4111-8111-111111111111', s2 = '22222222-2222-4222-8222-222222222222';
  const defaultEvents = mode === 'interactive'
    ? [
      { hook_event_name: 'SessionStart', source: 'startup', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, model: 'claude-haiku-5-5' },
      { hook_event_name: 'Stop', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, stop_hook_active: false },
      { hook_event_name: 'SessionStart', source: 'resume', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, model: 'claude-haiku-5-5' },
      { hook_event_name: 'Stop', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, stop_hook_active: false },
      { hook_event_name: 'SessionStart', source: 'clear', session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd },
      { hook_event_name: 'Stop', session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd, stop_hook_active: false },
    ]
    : [
      { hook_event_name: 'SessionStart', source: 'startup', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, model: 'claude-haiku-5-5' },
      { hook_event_name: 'Stop', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, stop_hook_active: false },
      { hook_event_name: 'SessionStart', source: 'resume', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, model: 'claude-haiku-5-5' },
      { hook_event_name: 'Stop', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, stop_hook_active: false },
    ];
  for (const payload of events ?? defaultEvents) fireHooks(join(runDir, 'home/.claude/settings.json'), payload, { ignoreMatchers });
  return { runDir, s1, s2, cwd };
}

test('SessionStart clear verdict passes with one attributed clear on a new session id and rejects missing, duplicate, misattributed or compact-substituted evidence', async (t) => {
  // Break caught: widened SessionStart must prove one clear firing per selected handler on a distinct session UUID,
  // reject missing/duplicate/reused-id/split-id clear evidence, and never count compaction as a new session.
  const { judgeRoute } = await selectionModule();
  const good = clearSelectionRun(t, 'good');
  assert.equal(invoke(dirname(good.runDir), ['verdict', good.runDir]).status, 0);
  const goodRoute = judgeRoute([good.runDir], { route: 'SessionStart', version: '2.1.355', mode: 'interactive' });
  assert.equal(goodRoute.ok, true, goodRoute.reports[0].checks.join(' | '));
  assert.deepEqual(goodRoute.reports[0].cases, ['clear', 'resume', 'startup']);

  // Missing clear fails both judgeSelection and judgeRoute.
  const { s1, s2, cwd } = good;
  const baseTwo = [
    { hook_event_name: 'SessionStart', source: 'startup', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, model: 'm' },
    { hook_event_name: 'Stop', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, stop_hook_active: false },
    { hook_event_name: 'SessionStart', source: 'resume', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, model: 'm' },
    { hook_event_name: 'Stop', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, stop_hook_active: false },
  ];
  const missing = clearSelectionRun(t, 'missing-clear', { events: baseTwo });
  assert.equal(invoke(dirname(missing.runDir), ['verdict', missing.runDir]).status, 1);
  const missingRoute = judgeRoute([missing.runDir], { route: 'SessionStart', version: '2.1.355', mode: 'interactive' });
  assert.equal(missingRoute.ok, false);
  assert.ok(missingRoute.reports[0].checks.includes('case clear: not shown FAIL'));

  // Duplicate clear (two clear invocations) fails both verdicts.
  const dup = clearSelectionRun(t, 'dup-clear', { events: [
    ...baseTwo,
    { hook_event_name: 'SessionStart', source: 'clear', session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd },
    { hook_event_name: 'SessionStart', source: 'clear', session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd },
    { hook_event_name: 'Stop', session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd, stop_hook_active: false },
  ] });
  assert.equal(invoke(dirname(dup.runDir), ['verdict', dup.runDir]).status, 1);
  const dupRoute = judgeRoute([dup.runDir], { route: 'SessionStart', version: '2.1.355', mode: 'interactive' });
  assert.equal(dupRoute.ok, false);
  assert.equal(selectionFinding('probe', dupRoute.reports[0], 'SessionStart').finding.status, 'drift', 'duplicate clear is drift, not unknown');

  // Reused session_id (clear has s1 instead of new s2) fails both verdicts as drift.
  const reused = clearSelectionRun(t, 'reused-id', { events: [
    ...baseTwo,
    { hook_event_name: 'SessionStart', source: 'clear', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd },
    { hook_event_name: 'Stop', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, stop_hook_active: false },
  ] });
  assert.equal(invoke(dirname(reused.runDir), ['verdict', reused.runDir]).status, 1);
  const reusedRoute = judgeRoute([reused.runDir], { route: 'SessionStart', version: '2.1.355', mode: 'interactive' });
  assert.equal(reusedRoute.ok, false);
  assert.equal(selectionFinding('probe', reusedRoute.reports[0], 'SessionStart').finding.status, 'drift');

  // Split session_id across selected handlers on clear fails both verdicts as drift.
  const split = clearSelectionRun(t, 'split-id');
  const clearFiles = readdirSync(join(split.runDir, 'payloads')).filter((f) => f.startsWith('SessionStart-2-')).sort();
  const clearPayloadFile = clearFiles.find((f) => readJson(join(split.runDir, 'payloads', f)).source === 'clear');
  const mutated = readJson(join(split.runDir, 'payloads', clearPayloadFile));
  mutated.session_id = '33333333-3333-4333-8333-333333333333';
  writeJson(join(split.runDir, 'payloads', clearPayloadFile), mutated);
  assert.equal(invoke(dirname(split.runDir), ['verdict', split.runDir]).status, 1);
  const splitRoute = judgeRoute([split.runDir], { route: 'SessionStart', version: '2.1.355', mode: 'interactive' });
  assert.equal(splitRoute.ok, false);
  assert.equal(selectionFinding('probe', splitRoute.reports[0], 'SessionStart').finding.status, 'drift');

  // Compaction cannot substitute for clear, and firing relay on compact fails; compact on s1 alongside clear on s2 passes judgeRoute as outside the route.
  const compactOnly = clearSelectionRun(t, 'compact-instead', { events: [
    ...baseTwo,
    { hook_event_name: 'SessionStart', source: 'compact', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, model: 'm' },
  ] });
  assert.equal(invoke(dirname(compactOnly.runDir), ['verdict', compactOnly.runDir]).status, 1);
  assert.equal(judgeRoute([compactOnly.runDir], { route: 'SessionStart', version: '2.1.355', mode: 'interactive' }).ok, false);

  const compactWithClear = clearSelectionRun(t, 'compact-and-clear', { events: [
    ...baseTwo,
    { hook_event_name: 'SessionStart', source: 'compact', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, model: 'm' },
    { hook_event_name: 'SessionStart', source: 'clear', session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd },
    { hook_event_name: 'Stop', session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd, stop_hook_active: false },
  ] });
  const routeCompact = judgeRoute([compactWithClear.runDir], { route: 'SessionStart', version: '2.1.355', mode: 'interactive' });
  assert.equal(routeCompact.ok, true, routeCompact.reports[0].checks.join(' | '));
  assert.deepEqual(routeCompact.reports[0].cases, ['clear', 'resume', 'startup']);
  assert.ok(routeCompact.reports[0].checks.some((line) => /source=compact expected \[0,3\] .*\(outside the route\) PASS/.test(line)));

  // Compaction claiming a brand-new session id fails judgeRoute as drift.
  const compactNewId = clearSelectionRun(t, 'compact-new-id', { events: [
    ...baseTwo,
    { hook_event_name: 'SessionStart', source: 'compact', session_id: '44444444-4444-4444-8444-444444444444', transcript_path: '/t/4.jsonl', cwd, model: 'm' },
    { hook_event_name: 'SessionStart', source: 'clear', session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd },
    { hook_event_name: 'Stop', session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd, stop_hook_active: false },
  ] });
  assert.equal(judgeRoute([compactNewId.runDir], { route: 'SessionStart', version: '2.1.355', mode: 'interactive' }).ok, false);

  // Print mode keeps startup and resume passing and excuses clear only when named notApplicable.
  const printRun = clearSelectionRun(t, 'print', { mode: 'print' });
  assert.equal(invoke(dirname(printRun.runDir), ['verdict', printRun.runDir]).status, 0);
  const printExcused = judgeRoute([printRun.runDir], { route: 'SessionStart', version: '2.1.355', mode: 'print', notApplicable: ['clear'] });
  assert.equal(printExcused.ok, true, printExcused.reports[0].checks.join(' | '));
  assert.deepEqual(printExcused.reports[0].cases, ['resume', 'startup']);
  assert.ok(printExcused.reports[0].checks.includes('case clear: not applicable in print mode'));

  // Missing session_id on present startup/resume payloads fails clear attribution in judgeRoute as drift (F3).
  const missingPriorId = clearSelectionRun(t, 'missing-prior-id', { events: [
    { hook_event_name: 'SessionStart', source: 'startup', transcript_path: '/t/s1.jsonl', cwd, model: 'm' },
    { hook_event_name: 'Stop', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, stop_hook_active: false },
    { hook_event_name: 'SessionStart', source: 'resume', transcript_path: '/t/s1.jsonl', cwd, model: 'm' },
    { hook_event_name: 'Stop', session_id: s1, transcript_path: `/t/${s1}.jsonl`, cwd, stop_hook_active: false },
    { hook_event_name: 'SessionStart', source: 'clear', session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd },
    { hook_event_name: 'Stop', session_id: s2, transcript_path: `/t/${s2}.jsonl`, cwd, stop_hook_active: false },
  ] });
  const missingPriorRoute = judgeRoute([missingPriorId.runDir], { route: 'SessionStart', version: '2.1.355', mode: 'interactive' });
  assert.equal(missingPriorRoute.ok, false);
  assert.equal(selectionFinding('probe', missingPriorRoute.reports[0], 'SessionStart').finding.status, 'drift');

  // Timing variant (--sleep 8) requires SessionStart:clear timeout evidence in debug-2.log (two round-2 timeouts for startup|resume|clear) (F2).
  const timed = clearSelectionRun(t, 'timed-clear');
  const timedExpected = readJson(join(timed.runDir, 'expected-entries.json'));
  timedExpected.SessionStart[0].timeout = 600;
  writeJson(join(timed.runDir, 'expected-entries.json'), timedExpected);
  const timedLog = readFileSync(join(timed.runDir, 'selection.log'), 'utf8').split('\n').filter((line) => !(line.startsWith('candidate SessionStart 1 ') && line.includes(' end '))).join('\n');
  writeFileSync(join(timed.runDir, 'selection.log'), timedLog);
  const timeoutLine = `2026-12-22T00:00:00.000Z [DEBUG] Hooks: SessionStart ['/usr/bin/node' '/x/selection.mjs' 'record' '/run' 'candidate' 'SessionStart' '1' '8'] timed out after 5000ms (5010ms)\n`;
  writeFileSync(join(timed.runDir, 'debug-1.log'), timeoutLine);
  writeFileSync(join(timed.runDir, 'debug-2.log'), timeoutLine);
  assert.equal(invoke(dirname(timed.runDir), ['verdict', '--sleep', '8', timed.runDir]).status, 1, 'one debug-2 timeout cannot cover both resume and clear');
  writeFileSync(join(timed.runDir, 'debug-2.log'), timeoutLine.repeat(2));
  assert.equal(invoke(dirname(timed.runDir), ['verdict', '--sleep', '8', timed.runDir]).status, 0, 'two debug-2 timeouts cover resume and clear');
});

test('mapSelection passes both real old and new Claude SessionStart shapes (personal and work) across startup, resume and clear', (t) => {
  // Break caught (relay-41a213, review-spec-8 I1): old personal /clear runs only lore while new adds tasks notices and
  // relay, and tasks widens startup|resume -> startup|resume|clear. Work home similarly widens claude-profile.
  const dir = scratch(t);
  const compactCmd = "/usr/bin/env -u CLAUDE_ENV_FILE 'PATH=/home/u/.local/bin:/usr/bin:/bin' /usr/bin/python3 ~/lore/hooks/claude-profile";
  const oldRelay = "'/usr/bin/node' '/opt/relay/v0.5.0/bin/relay.js' hook --harness claude-code --outer-ms 600000 --subscribers '/cfg/donor-2.json' SessionStart";
  const newRelay = "'/usr/bin/node' '/opt/relay/v0.16.0/bin/relay.js' hook --harness claude-code --outer-ms 600000 --subscribers '/cfg/claude-v0.16.0.json' SessionStart";
  const prep = (name, side, sessionStart) => {
    const src = join(dir, `${name}.json`), runDir = join(dir, `${name}-run`);
    writeJson(src, { hooks: { SessionStart: sessionStart } });
    const res = invoke(dir, ['prepare', '--settings', src, '--output', runDir, '--side', side]);
    assert.equal(res.status, 0, res.stderr);
    return runDir;
  };

  // Personal home: old vs new.
  const personalOld = prep('personal-old', 'baseline', [
    { matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', timeout: 5, command: 'lore hook checkout-rules' }] },
    { matcher: 'startup|resume', hooks: [{ type: 'command', timeout: 5, command: 'tasks notices --pretty' }] },
    { matcher: 'startup|resume', hooks: [{ type: 'command', timeout: 600, command: oldRelay }] },
  ]);
  const personalNew = prep('personal-new', 'candidate', [
    { matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', timeout: 5, command: 'lore hook checkout-rules' }] },
    { matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 5, command: 'tasks notices --pretty' }] },
    { matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 600, command: newRelay }] },
    { matcher: 'compact', hooks: [{ type: 'command', timeout: 5, command: compactCmd }] },
  ]);
  const personalManifest = join(dir, 'personal-manifest.json');
  const writePersonal = (clearOver = {}) => writeJson(personalManifest, { manifests: [
    { harness: 'claude-code', event: 'SessionStart', baselineKind: 'deployed-relay-plus-native', branches: [
      { name: 'lore-checkout-rules', role: 'native', migrates: false, settingsEntry: 'lore' },
      { name: 'tasks-notices', role: 'native', migrates: false, settingsEntry: 'tasks' },
      { name: 'deployed-relay', role: 'deployed-relay' },
    ], replacementMap: [{ invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' }] },
    { harness: 'claude-code', event: 'SessionStart', case: 'clear', baselineKind: 'native-only', branches: [
      { name: 'lore-checkout-rules', role: 'native', migrates: false, settingsEntry: 'lore' },
    ], candidateBranches: [
      { name: 'tasks-notices', role: 'native', settingsEntry: 'tasks', fixture: 'relay-fixture-native', argv: ['@FIXTURE@/bin/relay-fixture-native'] },
    ], replacementMap: [], ...clearOver },
  ] });
  writePersonal();
  const mappedPersonal = invoke(dir, ['map', personalManifest, personalOld, personalNew, 'SessionStart']);
  assert.equal(mappedPersonal.status, 0, mappedPersonal.stderr || mappedPersonal.stdout);
  assert.match(mappedPersonal.stdout, /SessionStart \[clear\] baseline: .*lore=lore-checkout-rules PASS/);
  assert.match(mappedPersonal.stdout, /SessionStart \[clear\] candidate: .*PASS/);
  assert.match(mappedPersonal.stdout, /SessionStart \[startup\] candidate: .*PASS/);
  assert.match(mappedPersonal.stdout, /SessionStart \[resume\] candidate: .*PASS/);

  // Omitting candidateBranches on clear fails mapSelection (tasks is unaccounted on clear).
  writePersonal({ candidateBranches: undefined });
  assert.equal(invoke(dir, ['map', personalManifest, personalOld, personalNew, 'SessionStart']).status, 1);

  // Widening a retained entry onto compact (outside bindingCases) or narrowing it fails mapSelection.
  const badCompact = prep('personal-bad-compact', 'candidate', [
    { matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', timeout: 5, command: 'lore hook checkout-rules' }] },
    { matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', timeout: 5, command: 'tasks notices --pretty' }] },
    { matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 600, command: newRelay }] },
    { matcher: 'compact', hooks: [{ type: 'command', timeout: 5, command: compactCmd }] },
  ]);
  const badNarrow = prep('personal-bad-narrow', 'candidate', [
    { matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 5, command: 'lore hook checkout-rules' }] },
    { matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 5, command: 'tasks notices --pretty' }] },
    { matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 600, command: newRelay }] },
    { matcher: 'compact', hooks: [{ type: 'command', timeout: 5, command: compactCmd }] },
  ]);
  writePersonal();
  assert.equal(invoke(dir, ['map', personalManifest, personalOld, badCompact, 'SessionStart']).status, 1, 'widening onto compact is outside bindingCases');
  assert.equal(invoke(dir, ['map', personalManifest, personalOld, badNarrow, 'SessionStart']).status, 1, 'narrowing a retained matcher fails');

  // Work home: old vs new (claude-profile has no explicit timeout and widens startup|resume -> startup|resume|clear; no tasks notices).
  const workOld = prep('work-old', 'baseline', [
    { matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', timeout: 5, command: 'lore hook checkout-rules' }] },
    { matcher: 'startup|resume', hooks: [{ type: 'command', command: '~/lore/hooks/claude-profile' }] },
    { matcher: 'startup|resume', hooks: [{ type: 'command', timeout: 600, command: oldRelay }] },
  ]);
  const workNew = prep('work-new', 'candidate', [
    { matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', timeout: 5, command: 'lore hook checkout-rules' }] },
    { matcher: 'startup|resume|clear', hooks: [{ type: 'command', command: '~/lore/hooks/claude-profile' }] },
    { matcher: 'startup|resume|clear', hooks: [{ type: 'command', timeout: 600, command: newRelay }] },
    { matcher: 'compact', hooks: [{ type: 'command', timeout: 5, command: compactCmd }] },
  ]);
  const workManifest = join(dir, 'work-manifest.json');
  writeJson(workManifest, { manifests: [
    { harness: 'claude-code', event: 'SessionStart', baselineKind: 'deployed-relay-plus-native', branches: [
      { name: 'lore-checkout-rules', role: 'native', migrates: false, settingsEntry: 'lore' },
      { name: 'claude-profile', role: 'native', migrates: false },
      { name: 'deployed-relay', role: 'deployed-relay' },
    ], replacementMap: [{ invocation: 'familiar', baseline: 'deployed-relay:familiar', candidate: 'candidate:familiar' }] },
    { harness: 'claude-code', event: 'SessionStart', case: 'clear', baselineKind: 'native-only', branches: [
      { name: 'lore-checkout-rules', role: 'native', migrates: false, settingsEntry: 'lore' },
    ], candidateBranches: [
      { name: 'claude-profile', role: 'native', fixture: 'relay-fixture-native', argv: ['@FIXTURE@/bin/relay-fixture-native'] },
    ], replacementMap: [] },
  ] });
  const mappedWork = invoke(dir, ['map', workManifest, workOld, workNew, 'SessionStart']);
  assert.equal(mappedWork.status, 0, mappedWork.stderr || mappedWork.stdout);
});
