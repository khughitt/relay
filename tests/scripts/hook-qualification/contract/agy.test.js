import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { planHooks } from '../../../../src/install/hooks.js';
import { parseQualification } from '../../../../src/install/qualification.js';
import { readStore, storePath } from '../../../../src/qualification/index.js';
import { wiringOf } from '../../../../scripts/hook-qualification/contract/alarms.mjs';
import { runAttempt } from '../../../../scripts/hook-qualification/contract/attempt.mjs';
import { contractBlock } from '../../../../scripts/hook-qualification/contract/cells.mjs';
import { declaredSettings, main, selectHarnessSettings } from '../../../../scripts/hook-qualification/contract/command.mjs';
import { readVersion } from '../../../../scripts/hook-qualification/contract/host.mjs';
import { IdentityMismatch, absentIn, probeMain, probeRun, routesFor } from '../../../../scripts/hook-qualification/contract/probe.mjs';
import { AGY_BINDINGS } from '../../../../scripts/hook-qualification/hook-settings.mjs';
import { ownedProcesses, versionIn } from '../../../../scripts/hook-qualification/live.mjs';
import * as agy from '../../../../scripts/hook-qualification/probes/agy.mjs';
import { prepareSelection } from '../../../../scripts/hook-qualification/selection.mjs';
import { driveAgyRun, hqAgyFile } from '../../../fixtures/agy-selection.mjs';
import { fixtureHost } from '../../../fixtures/contract-host.js';
import { fakeBinary } from '../../../fixtures/marker-binary.mjs';
import { CONTRACT, cell, check, ok, outerFindings, root, scratch, verdicts } from '../../../fixtures/probe-verdicts.js';
import { relayHook } from '../../../fixtures/six-routes.mjs';

// agy in the manual contract run (Task 7): a run-only harness whose binary identity is pinned. Fake binaries are
// ELF-headed files the kernel cannot execute; tests "run" one only through tests/fixtures/marker-binary.mjs, which
// appends to that binary's marker file, so an absent marker file shows the binary never ran.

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
  await assert.rejects(main(argv({ mode: 'headless' }), { env, network, versionOf }), /agy is probed in interactive and print mode, not headless/);
  assert.equal(seen.length, 1);
  await assert.rejects(main(argv({ mode: 'print' }), { env, network, versionOf }), /cannot read the agy version: stopped at version detection/);
  assert.equal(seen.length, 2, 'print mode reaches version detection as interactive does');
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
      driveAgyRun(options.output, { mode: options.mode, binary: identityOf(options.harnessBin, selectionVersion) });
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

test('an agy print probe runs every step in print mode and records a print block', async (t) => {
  // Break caught: a print block filled from interactive runs, which hq's admission would then read as print evidence.
  const { options } = agyProbeOptions(t, { mode: 'print' });
  const seams = agyProbeSeams(), modes = [];
  const block = await probeRun({ ...options, selectionRun: seams.selectionRun, liveProbe: async (probe) => { modes.push(probe.mode); return seams.liveProbe(probe); } });
  assert.equal(block.sessionMode, 'print');
  assert.deepEqual(modes, ['print', 'print', 'print', 'print']);
  assert.deepEqual(seams.calls.selection.map((call) => call.mode), ['print']);
  assert.deepEqual(block.routes.map((route) => [route.selection.status, route.decode.status, route.liveDelivery.status]), Array(4).fill(['passed', 'passed', 'passed']));
  parseQualification(JSON.stringify({ schema: 2, harness: 'agy', build: [], contract: [block] }));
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
