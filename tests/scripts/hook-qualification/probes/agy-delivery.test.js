import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { root, load, scratch, sub, passingRun, CAPTURE, FAKE_AGY, AGY_FIXTURES, hasTmux, MAIN_MODEL, fakeElf, timelineOf, candidateRuntime } from '../../../fixtures/qualification-probes.js';

// ---- agy: environment, binary, capture shim, phases and the delivery probe ----

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('the agy environment carries exactly the allowlisted keys, a dummy key and the stand-in base URL', async () => {
  // Break caught: a host credential, D-Bus address or setting leaking into the scratch agy session.
  const { agyEnvironment, BASE_URL_VARIABLE } = await load('agy.mjs');
  const env = agyEnvironment({ home: '/run/home', stateDir: '/run/state', baseUrl: 'http://127.0.0.1:9' });
  assert.equal(BASE_URL_VARIABLE, 'GOOGLE_GEMINI_BASE_URL');
  assert.deepEqual(Object.keys(env).sort(), ['GEMINI_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'HOME', 'LANG', 'PATH', 'RELAY_STATE_DIR', 'TERM']);
  assert.deepEqual([env.HOME, env.RELAY_STATE_DIR, env[BASE_URL_VARIABLE]], ['/run/home', '/run/state', 'http://127.0.0.1:9']);
  assert.match(env.GEMINI_API_KEY, /dummy/);
});

test('resolveBinary takes --harness-bin, then $AGY_BIN, then the default path, refuses a non-ELF file and never consults PATH', async (t) => {
  // Break caught: hq's bash launcher on PATH (which can call ops-policy and host-budget) run as the binary under test.
  const { resolveBinary } = await load('agy.mjs');
  const base = realpathSync(scratch(t));
  const elf = fakeElf(join(base, 'elf', 'agy'));
  const launcher = join(base, 'launcher');
  writeFileSync(launcher, '#!/bin/bash\nexec "$AGY_BIN" "$@"\n', { mode: 0o755 });
  assert.equal(resolveBinary({ harnessBin: elf, env: {} }), elf);
  assert.throws(() => resolveBinary({ harnessBin: launcher, env: {} }), /not an ELF/);
  assert.throws(() => resolveBinary({ env: { AGY_BIN: launcher } }), /not an ELF/);
  assert.equal(resolveBinary({ env: { AGY_BIN: elf, HOME: join(base, 'none') } }), elf);
  const home = join(base, 'home'), installed = fakeElf(join(home, '.local/share/agy/agy'));
  assert.equal(resolveBinary({ env: { HOME: home } }), installed);
  const path = join(base, 'path');
  fakeElf(join(path, 'agy'));
  assert.throws(() => resolveBinary({ env: { HOME: join(base, 'empty'), PATH: path } }), /no agy binary/);
});

test('the capture shim forwards stdout, stderr and the exit status byte for byte, and records the reply between two timeline lines', (t) => {
  // Break caught: a shim that changes what agy sees, or a Stop reply the verdict cannot read or order.
  const run = realpathSync(scratch(t));
  mkdirSync(join(run, 'cfg'));
  const subscribers = join(run, 'cfg', 'subscribers.json');
  writeFileSync(subscribers, '{"schema":3,"searchPath":[],"subscribers":[]}\n');
  const hook = join(run, 'hook.sh');
  writeFileSync(hook, '#!/bin/sh\ncat > "$1"\nprintf \'{"decision":"continue"}\\377\\000tail\'\nprintf \'diagnostic\\n\\376\' >&2\nexit 3\n', { mode: 0o755 });
  const payload = JSON.stringify({ conversationId: 'conv-1', executionNum: 1, hookEventName: 'Stop' });
  const env = { PATH: '/usr/bin:/bin', HOME: run, GEMINI_API_KEY: 'fake-key' };
  const direct = spawnSync(hook, [join(run, 'seen-direct'), '--subscribers', subscribers], { input: payload, env });
  const wrapped = spawnSync(process.execPath, [CAPTURE, run, 'Stop', '--', hook, join(run, 'seen-wrapped'), '--subscribers', subscribers], { input: payload, env });
  assert.equal(direct.status, 3);
  assert.deepEqual([wrapped.stdout, wrapped.stderr, wrapped.status, wrapped.signal], [direct.stdout, direct.stderr, direct.status, direct.signal]);
  assert.equal(readFileSync(join(run, 'seen-wrapped'), 'utf8'), payload);
  const [file, ...more] = readdirSync(join(run, 'capture'));
  assert.equal(more.length, 0);
  assert.match(file, /^\d+-\d+-Stop\.json$/);
  const record = JSON.parse(readFileSync(join(run, 'capture', file), 'utf8'));
  assert.deepEqual({ event: record.event, argv: record.argv, stdin: record.stdin, stdout: record.stdout, stderr: record.stderr, status: record.status, signal: record.signal },
    { event: 'Stop', argv: [hook, join(run, 'seen-wrapped'), '--subscribers', subscribers], stdin: payload, stdout: direct.stdout.toString('utf8'),
      stderr: direct.stderr.toString('utf8'), status: 3, signal: null });
  assert.equal(record.subscribersSha256, sha256(readFileSync(subscribers)));
  assert.ok(record.start <= record.end);
  const lines = timelineOf(join(run, 'timeline.jsonl'));
  assert.deepEqual(lines.map(({ source, edge, event, conversationId, executionNum, phase }) => ({ source, edge, event, conversationId, executionNum, phase })),
    ['start', 'end'].map((edge) => ({ source: 'hook', edge, event: 'Stop', conversationId: 'conv-1', executionNum: 1, phase: null })));
  assert.equal(lines[1].record, file);
  const killed = spawnSync(process.execPath, [CAPTURE, run, 'SessionStart', '--', '/bin/sh', '-c', 'kill -TERM $$'], { input: '{}', env });
  assert.equal(killed.signal, 'SIGTERM', 'a hook killed by a signal is reported to agy as killed by that signal');
});

test('the native recorder names an agy event from hookEventName', (t) => {
  // Break caught: agy payloads carry no hook_event_name, so every native agy record read as event none.
  const logs = scratch(t);
  assert.equal(sub(logs, ['native', 'Stop'], JSON.stringify({ hookEventName: 'Stop', executionNum: 0 })).status, 0);
  assert.equal(readdirSync(logs).filter((file) => /-native-Stop-Stop\.json$/.test(file)).length, 1);
});

/** A recorded agy delivery run on disk: the real agy payload fixtures as captured stdin, every expectation met. */
async function agyDeliveryRun(t) {
  const { PROBES } = await load('agy.mjs');
  const run = realpathSync(scratch(t)), M = 'abc123', home = join(run, 'home');
  const payload = (name) => readFileSync(join(AGY_FIXTURES, `${name}.json`), 'utf8').replaceAll('<sandbox-home>', home);
  const cid = JSON.parse(payload('Stop')).conversationId;
  for (const name of ['subs', 'native', 'requests', 'work', 'capture', 'state']) mkdirSync(join(run, name), { recursive: true });
  const write = (path, value) => writeFileSync(join(run, path), typeof value === 'string' ? value : JSON.stringify(value));
  write('probe.json', { schema: 1, harness: 'agy', version: '1.6.1', sessionMode: 'interactive', platform: 'linux', probe: 'delivery', marker: M,
    relay: { commit: 'f'.repeat(40), dirty: false }, binary: { path: '/opt/agy/agy', sha256: '0'.repeat(64), version: '1.6.1' }, expect: PROBES.delivery.expect({ marker: M }) });
  const notice = `BEGIN-SS${M} ${'c'.repeat(10000 - `BEGIN-SS${M} `.length - ` END-SS${M}`.length)} END-SS${M}`;
  const envelope = (kind, nativeEvent) => JSON.stringify({ schema: 2, type: 'event', event: { kind, harness: 'agy', nativeEvent } });
  write('subs/1000-11-notice-session-start-SessionStart.json', envelope('session-start', 'SessionStart'));
  write('subs/1001-12-observe-session-start-SessionStart.json', envelope('session-start', 'SessionStart'));
  write('subs/3000-21-guard-turn-end-Stop.json', envelope('turn-end', 'Stop'));
  write('subs/3001-22-observe-turn-end-Stop.json', envelope('turn-end', 'Stop'));
  const request = (n, model, texts) => write(`requests/model-${n}.json`, { route: `/v1beta/models/${model}:streamGenerateContent?alt=sse`, model, main: model === MAIN_MODEL,
    body: { systemInstruction: { parts: [{ text: 'agy system' }] }, contents: texts.map((text) => ({ role: 'user', parts: [{ text }] })), tools: [{ functionDeclarations: [] }] } });
  request(1, MAIN_MODEL, [notice, `probe delivery ${M}`]);
  request(2, 'gemini-lite', ['title please']);
  const capture = (at, pid, event, stdin, stdout) => write(`capture/${at}-${pid}-${event}.json`, { event, argv: ['/usr/bin/node', '/r/bin/relay.js', 'hook', event], stdin, stdout,
    stderr: '', status: 0, signal: null, start: at, end: at + 500, subscribersSha256: 'a'.repeat(64), phase: null });
  capture(900, 10, 'SessionStart', payload('SessionStart'), `${JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: notice } }] })}\n`);
  capture(2900, 20, 'Stop', payload('Stop'), '');
  const hookLine = (edge, event, at, pid) => ({ source: 'hook', edge, event, conversationId: cid, executionNum: event === 'Stop' ? 0 : null, phase: null, pid, at });
  write('timeline.jsonl', [hookLine('start', 'SessionStart', 900, 10), hookLine('end', 'SessionStart', 1400, 10), { source: 'model', n: 1, main: true, at: 1500 },
    { source: 'model', n: 2, main: false, at: 1600 }, hookLine('start', 'Stop', 2900, 20), hookLine('end', 'Stop', 3400, 20)].map((line) => `${JSON.stringify(line)}\n`).join(''));
  write('registry.json', { schema: 2, generation: '00000000-0000-4000-8000-000000000000', revision: 2,
    agents: { [`agy:${cid}`]: { id: `agy:${cid}`, harness: 'agy', sessionId: cid, scope: 'session', state: 'done' } } });
  for (const [name, value] of [['survivors.json', []], ['lifetimes.json', []], ['kills.json', []], ['reap.json', { status: 0, stdout: '', stderr: '' }]]) write(name, value);
  return { run, M, notice, cid, write, request, capture, MAIN_MODEL };
}

test('the agy delivery verdict passes on a recorded run and fails on a truncated notice, one only in an auxiliary request, or one past the first main request', async (t) => {
  // Break caught: a clipped notice, the title model's request or a later turn crediting SessionStart delivery.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const failing = async (mutate) => { const f = await agyDeliveryRun(t); mutate(f); return judgeRun(loadRun(f.run)).checks.filter((c) => c.status === 'failed').map((c) => c.name); };
  const good = await agyDeliveryRun(t);
  const verdict = judgeRun(loadRun(good.run));
  assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
  assert.deepEqual(verdict.checks.map((c) => c.name), ['probe-record', 'relay-clean', 'context SessionStart', 'observers', 'stop allowed', 'registry row', 'cleanup']);
  assert.equal(verdict.modelRequests, 1, 'the auxiliary title request is not a main request');
  assert.deepEqual(verdict.binary, { path: '/opt/agy/agy', sha256: '0'.repeat(64), version: '1.6.1' });
  assert.deepEqual(await failing((f) => f.request(1, f.MAIN_MODEL, [`${f.notice.slice(0, 5000)} END-SS${f.M}`, 'probe'])), ['context SessionStart']);
  assert.deepEqual(await failing((f) => { f.request(1, f.MAIN_MODEL, ['probe']); f.request(2, 'gemini-lite', [f.notice]); }), ['context SessionStart']);
  assert.deepEqual(await failing((f) => { f.request(1, f.MAIN_MODEL, ['probe']); f.request(3, f.MAIN_MODEL, [f.notice]); }), ['context SessionStart']);
  assert.deepEqual(await failing((f) => f.write('registry.json', { schema: 2, agents: {} })), ['registry row']);
});

test('an agy delivery verdict fails when a Stop hook has no capture record or its captured reply is not the allow reply', async (t) => {
  // Break caught: a Stop verdict with no producer, or a held turn passing as the allowing guard.
  const { loadRun, judgeRun } = await load('verdict.mjs');
  const failing = async (mutate) => { const f = await agyDeliveryRun(t); mutate(f); return judgeRun(loadRun(f.run)).checks.filter((c) => c.status === 'failed').map((c) => c.name); };
  assert.deepEqual(await failing((f) => rmSync(join(f.run, 'capture', '2900-20-Stop.json'))), ['stop allowed']);
  assert.deepEqual(await failing((f) => f.capture(2900, 20, 'Stop', readFileSync(join(AGY_FIXTURES, 'Stop.json'), 'utf8'), '{"decision":"continue","reason":"held"}\n')), ['stop allowed']);
  assert.deepEqual(await failing((f) => rmSync(join(f.run, 'timeline.jsonl'))), ['stop allowed']);
  assert.deepEqual(await failing((f) => rmSync(join(f.run, 'subs', '3000-21-guard-turn-end-Stop.json'))), ['stop allowed']);
});

test('loadRun keeps Gemini main requests in request order and leaves auxiliary ones out', async (t) => {
  // Break caught: model-10 sorting before model-2, or a title request counted as the first main request.
  const { loadRun } = await load('verdict.mjs');
  const run = scratch(t);
  mkdirSync(join(run, 'requests'));
  for (let n = 1; n <= 11; n++) writeFileSync(join(run, 'requests', `model-${n}.json`), JSON.stringify({ route: 'r', model: 'm', main: n !== 2, body: { contents: [{ parts: [{ text: `turn ${n}` }] }] } }));
  assert.deepEqual(loadRun(run).requests.map((request) => request.text), [1, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((n) => `turn ${n}`));
});

test('agy probes run planHooks\'s command behind the capture shim only where the verdict reads relay\'s reply; outer probes run it directly', async () => {
  // Break caught: a kill that reaches only the shim crediting containment, or a wrapped probe with no reply to read.
  const { probeSettings } = await load('cli.mjs');
  const agy = await load('agy.mjs');
  const { agyGroup, relayLines } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/agy-hooks.mjs')).href);
  const { AGY_BINDINGS } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/hook-settings.mjs')).href);
  const candidate = await candidateRuntime();
  const node = '/usr/bin/node', relayBin = '/r/bin/relay.js', subscribersPath = '/run/cfg/subscribers.json';
  const dirs = Object.fromEntries(['subs', 'native', 'state', 'cfg', 'bin', 'work', 'requests'].map((name) => [name, `/run/${name}`]));
  const ctx = { root: '/run', dirs, marker: 'm', node, sub: '/repo/probes/subscriber.mjs', harness: 'agy', mode: 'interactive', timeline: '/run/timeline.jsonl' };
  const planned = JSON.parse(candidate.planHooks({ text: '{}', harness: 'agy', relayBin, nodeBin: node, subscribersPath, bindings: AGY_BINDINGS })).hooks;
  const wrapped = ['delivery', 'stop-retry', 'stop-wake', 'stop-fail-open', 'cancel'];
  for (const name of ['delivery', 'outer-timeout', 'outer-kill', 'schedule']) assert.ok(agy.PROBES[name], `agy defines ${name}`);
  for (const [name, definition] of Object.entries(agy.PROBES)) {
    assert.equal(definition.capture === true, wrapped.includes(name), `${name} capture`);
    const { table } = agyGroup(probeSettings({ module: agy, definition, ctx, candidate, harness: 'agy', node, relayBin, subscribersPath }));
    for (const event of ['SessionStart', 'Stop']) {
      const lines = relayLines(table, event).map((line) => line.command);
      if (definition.relay === false) { assert.deepEqual(lines, [], `${name} ${event}`); continue; }
      const command = planned[event][0].hooks[0].command;
      assert.deepEqual(lines, [wrapped.includes(name) ? `'/run/bin/relay-probe-capture' '/run' ${event} -- ${command}` : command], `${name} ${event}`);
    }
  }
  const codex = await load('codex.mjs');
  assert.throws(() => probeSettings({ module: codex, definition: { ...codex.PROBES.delivery, capture: true }, ctx: { ...ctx, harness: 'codex' }, candidate, harness: 'codex', node, relayBin, subscribersPath }), /capture/);
});

test('a capture shim left running in a wrapped probe is a run survivor and fails the cleanup check', async (t) => {
  // Break caught: a hung shim holding agy's hook open while the run reports a clean exit.
  const { scanProcesses, ownedByRun, runPrograms } = await load('cli.mjs');
  const { judgeRun } = await load('verdict.mjs');
  const proc = scratch(t), runRoot = '/runs/agy-delivery-1', relayBin = '/r/bin/relay.js';
  const dirs = { bin: `${runRoot}/bin` };
  const add = (pid, ppid, argv) => { mkdirSync(join(proc, String(pid))); writeFileSync(join(proc, String(pid), 'cmdline'), `${argv.join('\0')}\0`); writeFileSync(join(proc, String(pid), 'stat'), `${pid} (x) S ${ppid} 1`); };
  add(10, 1, ['node', 'cli.mjs', 'run', '--output', runRoot]);
  add(30, 1, ['/usr/bin/node', CAPTURE, runRoot, 'Stop', '--', '/usr/bin/node', relayBin, 'hook', '--harness', 'agy', '--outer-ms', '60000', '--subscribers', '/elsewhere/subscribers.json', 'Stop']);
  const scan = (capture) => scanProcesses((argv) => ownedByRun(argv, { root: runRoot, programs: runPrograms({ dirs, relayBin, capture }) }), { proc, self: 10, parent: 1 });
  assert.deepEqual(scan(true).map((entry) => entry.pid), [30]);
  assert.deepEqual(scan(false).map((entry) => entry.pid), [], 'an unwrapped probe has no shim program');
  const run = { ...passingRun(), survivors: scan(true).map(({ pid, argv }) => ({ pid, argv: argv.slice(0, 6) })) };
  assert.deepEqual(judgeRun(run).checks.filter((c) => c.status === 'failed').map((c) => c.name), ['cleanup']);
});

test('phase files are validated before launch and a swap reaches the timeline before the next turn\'s hook lines', async (t) => {
  // Break caught: an inadmissible phase found only mid-run, or a hook attributed to the phase before the swap.
  const { probeConfigs, admitConfigs, installConfigs } = await load('cli.mjs');
  const { KINDS } = await load('agy.mjs');
  const candidate = await candidateRuntime();
  const run = realpathSync(scratch(t));
  const dirs = Object.fromEntries(['subs', 'cfg', 'bin'].map((name) => [name, join(run, name)]));
  for (const path of Object.values(dirs)) mkdirSync(path);
  const guard = (mode, extra = {}) => ({ name: 'stop-guard', role: 'guard', kinds: ['turn-end'], mode, ...extra });
  const phases = [{ name: 'missing', cause: 'missing', subscribers: [guard([], { command: 'relay-probe-missing' })] }, { name: 'denial', cause: 'denial', subscribers: [guard(['guard', 'x'])] }];
  const configsOf = (list) => probeConfigs({ definition: { capture: true, phases: () => list }, ctx: { marker: 'm', dirs }, harness: 'agy', dirs });
  const admit = (list) => admitConfigs({ candidate, harness: 'agy', kinds: KINDS, relay: true, configs: configsOf(list) });
  admit(phases);
  assert.throws(() => admit([...phases, { name: 'slow', subscribers: [guard(['hang', '90'], { timeoutMs: 59000 })] }]), /phase slow/);
  assert.throws(() => admit([...phases, { name: 'bad', subscribers: [guard(['x'], { role: 'nonsense' })] }]), /phase bad/);
  assert.throws(() => probeConfigs({ definition: { subscribers: () => [], phases: () => phases }, ctx: {}, harness: 'agy', dirs }), /subscribers or phases/);
  assert.throws(() => configsOf([phases[0], { ...phases[1], name: 'missing' }]), /phase names/);
  const subscribersPath = join(dirs.cfg, 'subscribers.json'), timeline = join(run, 'timeline.jsonl');
  assert.throws(() => installConfigs({ cfgDir: dirs.cfg, subscribersPath, timeline, configs: configsOf([phases[0], { ...phases[0], name: 'again' }]) }), /same subscriber file/);
  rmSync(dirs.cfg, { recursive: true }); mkdirSync(dirs.cfg); rmSync(timeline, { force: true });
  const installed = installConfigs({ cfgDir: dirs.cfg, subscribersPath, timeline, configs: configsOf(phases) });
  const file = (name) => readFileSync(join(dirs.cfg, `subscribers.${name}.json`));
  assert.deepEqual(readFileSync(subscribersPath), file('missing'));
  const env = { PATH: '/usr/bin:/bin', HOME: run, GEMINI_API_KEY: 'fake-key' };
  const hook = () => spawnSync(process.execPath, [CAPTURE, run, 'Stop', '--', '/bin/sh', '-c', 'cat >/dev/null', 'sh', '--subscribers', subscribersPath],
    { input: JSON.stringify({ conversationId: 'c1', executionNum: 0 }), env });
  assert.equal(hook().status, 0);
  installed.swap('denial');
  assert.deepEqual(readFileSync(subscribersPath), file('denial'));
  assert.equal(statSync(subscribersPath).mode & 0o777, 0o600);
  assert.equal(hook().status, 0);
  assert.deepEqual(timelineOf(timeline).map(({ source, edge, phase, cause }) => [source, edge ?? null, phase, cause ?? null]), [
    ['driver', null, 'missing', 'missing'], ['hook', 'start', 'missing', null], ['hook', 'end', 'missing', null],
    ['driver', null, 'denial', 'denial'], ['hook', 'start', 'denial', null], ['hook', 'end', 'denial', null]]);
  const records = readdirSync(join(run, 'capture')).sort().map((name) => JSON.parse(readFileSync(join(run, 'capture', name), 'utf8')));
  assert.deepEqual(records.map((record) => record.subscribersSha256), [sha256(file('missing')), sha256(file('denial'))]);
  assert.throws(() => installed.swap('nope'), /unknown phase nope/);
});

test('a fake agy delivery run through cli.mjs completes the budget loop with AGY_BINDINGS and records the binary and base URL', { skip: !hasTmux, timeout: 180000 }, async (t) => {
  // Break caught: agy reaching the candidate's selectBindings (which refuses it), or a run whose evidence names no binary.
  const path = realpathSync(scratch(t));
  const { runProbe } = await load('cli.mjs');
  const { BASE_URL_VARIABLE } = await load('agy.mjs');
  const { agyGroup, relayLines } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/agy-hooks.mjs')).href);
  const binary = fakeElf(join(path, 'agy-bin', 'agy')), output = join(path, 'run');
  const verdict = await runProbe({ harness: 'agy', probe: 'delivery', output, harnessBin: binary, hostEnv: { HOME: join(path, 'host-home') },
    harnessExec: () => [process.execPath, FAKE_AGY, MAIN_MODEL], network: () => ['lo'] });
  const record = JSON.parse(readFileSync(join(output, 'probe.json'), 'utf8'));
  assert.deepEqual(record.binary, { path: binary, sha256: sha256(readFileSync(binary)), version: '1.6.1' });
  assert.equal(record.version, '1.6.1');
  assert.equal(record.model.variable, BASE_URL_VARIABLE);
  assert.match(record.model.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  // The scratch home starts past agy's first-run wizard and trust prompt, and asks before every command.
  assert.deepEqual(JSON.parse(readFileSync(join(output, 'home/.gemini/antigravity-cli/settings.json'), 'utf8')), { modelProvider: 'gemini', agentMode: 'accept-edits',
    toolPermission: 'request-review', permissions: { ask: ['command(*)'] }, trustedWorkspaces: [join(output, 'work')] });
  assert.deepEqual(JSON.parse(readFileSync(join(output, 'home/.gemini/antigravity-cli/cache/onboarding.json'), 'utf8')),
    { consumerOnboardingComplete: true, enterpriseOnboardingComplete: false, onboardingComplete: true });
  const { table } = agyGroup(readFileSync(join(output, 'home/.gemini/config/hooks.json'), 'utf8'));
  assert.ok(relayLines(table, 'Stop')[0].command.startsWith(`'${join(output, 'bin/relay-probe-capture')}' '${output}' Stop -- `));
  assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
  const sources = timelineOf(join(output, 'timeline.jsonl')).map((line) => line.source === 'hook' ? `${line.edge} ${line.event}` : `${line.source} ${line.main}`);
  assert.deepEqual(sources, ['start SessionStart', 'end SessionStart', 'model true', 'model false', 'start Stop', 'end Stop']);
});

test('a native-only fake agy run has no relay entry and completes', { skip: !hasTmux, timeout: 180000 }, async (t) => {
  // Break caught: a relay: false probe pushed through the budget loop or given a relay line it never asked for.
  const path = realpathSync(scratch(t));
  const { runProbe } = await load('cli.mjs');
  const { agyGroup, relayLines } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/agy-hooks.mjs')).href);
  const output = join(path, 'run');
  const verdict = await runProbe({ harness: 'agy', probe: 'schedule', output, harnessBin: fakeElf(join(path, 'agy')), hostEnv: { HOME: path },
    harnessExec: () => [process.execPath, FAKE_AGY, MAIN_MODEL], network: () => ['lo'] });
  const { table } = agyGroup(readFileSync(join(output, 'home/.gemini/config/hooks.json'), 'utf8'));
  for (const event of ['SessionStart', 'Stop']) {
    assert.deepEqual(relayLines(table, event), []);
    assert.equal(table[event].length, 2);
  }
  assert.equal(verdict.checks.find((c) => c.name === 'schedule')?.status, 'passed', JSON.stringify(verdict.checks));
  assert.deepEqual(Object.keys(verdict.findings.schedule.byEvent).sort(), ['SessionStart', 'Stop']);
});

test('a fake agy print delivery run through cli.mjs is one agy -p process, needs no tmux and passes its verdict as print', { timeout: 120000 }, async (t) => {
  // Break caught: a print run recorded as interactive, driven through the TUI, or whose expectations are weaker than the interactive ones.
  const path = realpathSync(scratch(t));
  const { runProbe } = await load('cli.mjs');
  const { PROBES } = await load('agy.mjs');
  const output = join(path, 'run');
  const verdict = await runProbe({ harness: 'agy', probe: 'delivery', mode: 'print', output, harnessBin: fakeElf(join(path, 'agy')), hostEnv: { HOME: path },
    harnessExec: () => [process.execPath, FAKE_AGY, MAIN_MODEL], network: () => ['lo'] });
  assert.equal(verdict.passed, true, JSON.stringify(verdict.checks.filter((c) => c.status !== 'passed')));
  assert.equal(verdict.sessionMode, 'print');
  assert.deepEqual(verdict.checks.map((c) => c.name).filter((name) => /context|observers|stop allowed|registry/.test(name)), ['context SessionStart', 'observers', 'stop allowed', 'registry row']);
  assert.equal(PROBES.delivery.print.expect, PROBES.delivery.expect);
  assert.deepEqual(readdirSync(output).filter((file) => /^(pane-|result-|stderr-)/.test(file)).sort(), ['result-1.json', 'stderr-1.log']);
  assert.deepEqual(timelineOf(join(output, 'timeline.jsonl')).map((line) => line.source === 'driver' ? `${line.kind} ${line.turn}` : line.source === 'hook' ? `${line.edge} ${line.event}` : `model ${line.main}`),
    ['turn 1', 'start SessionStart', 'end SessionStart', 'model true', 'model false', 'start Stop', 'end Stop']);
});

test('the agy print driver resumes the first turn\'s conversation, and refuses a failed turn, a missing id and a resume that changed conversation', async (t) => {
  // Break caught: a second turn judged as a refire of the first conversation when agy started a new one, or a failed turn read as evidence.
  const { agyPrintTurns } = await load('agy.mjs');
  const path = realpathSync(scratch(t)), timeline = join(path, 'timeline.jsonl');
  const drive = async (results, turns) => {
    const calls = [];
    const owner = { run: async (executable, args) => { calls.push([executable, ...args]); return { code: 0, signal: null, stdout: '', stderr: '', ...results[calls.length - 1] }; } };
    const ids = await agyPrintTurns({ executable: '/agy', args: ['lead'], env: {}, cwd: path, root: path, owner, log: () => {}, timeline, turns });
    return { calls, ids };
  };
  const envelope = (id) => ({ stdout: `${JSON.stringify({ conversation_id: id, status: 'SUCCESS' })}\n` });
  const { calls, ids } = await drive([envelope('c1'), envelope('c1'), envelope('c2')], [{ prompt: 'one' }, { prompt: 'two', resume: true }, { prompt: 'three' }]);
  assert.deepEqual(calls, [['/agy', 'lead', '-p', 'one', '--output-format', 'json'], ['/agy', 'lead', '-p', 'two', '--output-format', 'json', '--conversation', 'c1'], ['/agy', 'lead', '-p', 'three', '--output-format', 'json']]);
  assert.deepEqual(ids.map((turn) => turn.id), ['c1', 'c1', 'c2']);
  assert.ok(ids.every((turn) => turn.from <= turn.to));
  const settled = (await drive([envelope('c1'), envelope('c1')], [{ prompt: 'one', settleMs: 60 }, { prompt: 'two', resume: true }])).ids;
  assert.ok(settled[1].from - settled[0].to >= 55, 'the driver keeps watching for settleMs after a turn\'s process exits');
  assert.deepEqual(timelineOf(timeline).slice(0, 3).map((line) => [line.source, line.kind, line.turn]), [['driver', 'turn', 1], ['driver', 'turn', 2], ['driver', 'turn', 3]]);
  await assert.rejects(drive([{ code: 1, stderr: 'authentication required' }], [{ prompt: 'one' }]), /print turn 1 failed; see stderr-1\.log/);
  await assert.rejects(drive([{ stdout: 'not json' }], [{ prompt: 'one' }]), /print turn 1 returned no conversation_id/);
  await assert.rejects(drive([{ stdout: '{"status":"SUCCESS"}' }], [{ prompt: 'one' }]), /print turn 1 returned no conversation_id/);
  await assert.rejects(drive([envelope('c1'), envelope('c2')], [{ prompt: 'one' }, { prompt: 'two', resume: true }]), /print turn 2 resumed conversation c1 but ran in c2/);
  await assert.rejects(drive([], [{ prompt: 'one', resume: true }]), /the first print turn starts the conversation/);
});

test('a run its driver failed keeps failing when its directory is judged again', { timeout: 120000 }, async (t) => {
  // Break caught: `cli.mjs verdict DIR` printing PASS for a pilot whose agy -p exited non-zero after its hooks had run.
  const path = realpathSync(scratch(t)), output = join(path, 'run'), wrapper = join(path, 'failing-agy.sh');
  writeFileSync(wrapper, `#!/bin/sh\n'${process.execPath}' '${FAKE_AGY}' '${MAIN_MODEL}' "$@"\ncase "$1" in --version) exit 0;; esac\nexit 3\n`, { mode: 0o755 });
  const { runProbe } = await load('cli.mjs');
  const { loadRun, judgeRun } = await load('verdict.mjs');
  await assert.rejects(runProbe({ harness: 'agy', probe: 'delivery', mode: 'print', output, harnessBin: fakeElf(join(path, 'agy')), hostEnv: { HOME: path },
    harnessExec: () => ['/bin/sh', wrapper], network: () => ['lo'] }), /print turn 1 failed/);
  const verdict = judgeRun(loadRun(output));
  assert.equal(verdict.passed, false);
  assert.deepEqual(verdict.checks.filter((c) => c.status === 'failed').map((c) => [c.name, c.detail]), [['driver', 'print turn 1 failed; see stderr-1.log']]);
});
