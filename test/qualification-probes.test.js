import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = join(root, 'scripts/hook-qualification/probes');
const load = (name) => import(pathToFileURL(join(dir, name)).href);
const scratch = (t) => { const path = mkdtempSync(join(tmpdir(), 'relay-probes-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path; };
const sub = (logDir, args, input) => spawnSync(process.execPath, [join(dir, 'subscriber.mjs'), logDir, ...args],
  { input, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: logDir }, timeout: 10000 });

test('the probe program answers as a guard, a notice and a native recorder, and logs each input', (t) => {
  // Break caught: a guard that never denies, or a notice clipped short of its size, passes delivery probes falsely.
  const logs = scratch(t);
  const envelope = (text) => JSON.stringify({ event: { kind: 'prompt', nativeEvent: 'UserPromptSubmit' }, private: { prompt: text } });
  assert.deepEqual(JSON.parse(sub(logs, ['guard', 'blockme'], envelope('please blockme')).stdout), { decision: 'deny', reason: 'PROBE-DENY blockme by the probe subscriber' });
  assert.deepEqual(JSON.parse(sub(logs, ['guard', 'blockme'], envelope('harmless')).stdout), { decision: 'allow' });
  const notice = JSON.parse(sub(logs, ['notice', '10000', 'SSabc'], envelope('x')).stdout).context;
  assert.equal(notice.length, 10000);
  assert.match(notice, /^BEGIN-SSabc c+ END-SSabc$/);
  assert.equal(sub(logs, ['native', 'Stop'], JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: true })).status, 0);
  const files = readdirSync(logs);
  assert.equal(files.filter((file) => /-guard-prompt-UserPromptSubmit\.json$/.test(file)).length, 2);
  assert.equal(files.filter((file) => /-native-Stop-Stop\.json$/.test(file)).length, 1);
});

test('a sleeping native hook logs its start and end for the scheduling verdict', (t) => {
  // Break caught: a schedule entry without both times cannot show whether two hooks overlapped.
  const logs = scratch(t);
  assert.equal(sub(logs, ['sleep', 'a', '0.2'], JSON.stringify({ hook_event_name: 'PreToolUse' })).status, 0);
  const [entry] = readFileSync(join(logs, 'schedule.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(entry.label, 'a');
  assert.equal(entry.event, 'PreToolUse');
  assert.ok(entry.end - entry.start >= 200);
});

test('scheduling classifies overlapping pairs as parallel and back-to-back pairs as serial', async () => {
  // Break caught: the Codex latency rows depend on this classification; a mixed or unpaired run must not read as parallel.
  const { scheduling } = await load('verdict.mjs');
  const pair = (event, a, b) => [{ label: 'a', event, start: a, end: a + 2000 }, { label: 'b', event, start: b, end: b + 2000 }];
  assert.deepEqual(scheduling(pair('Stop', 0, 3), ['a', 'b'], 2000).Stop.map((d) => d.kind), ['parallel']);
  assert.deepEqual(scheduling(pair('Stop', 0, 2001), ['a', 'b'], 2000).Stop.map((d) => d.kind), ['serial']);
  assert.deepEqual(scheduling(pair('Stop', 0, 1500), ['a', 'b'], 2000).Stop.map((d) => d.kind), ['unclear']);
  assert.deepEqual(scheduling(pair('Stop', 0, 1).slice(0, 1), ['a', 'b'], 2000).Stop.map((d) => d.kind), ['unpaired']);
});

/** A run as loadRun returns it, with every expectation met; tests break one field each. */
function passingRun() {
  const M = 'abc123';
  const context = `BEGIN-SS${M} ${'c'.repeat(10000 - `BEGIN-SS${M} `.length - ` END-SS${M}`.length)} END-SS${M}`;
  return {
    meta: { schema: 1, harness: 'codex', version: '0.172.0', sessionMode: 'interactive', platform: 'linux', probe: 'delivery', marker: M,
      relay: { commit: 'f'.repeat(40), dirty: false },
      expect: { contexts: [{ label: 'SessionStart', marker: `SS${M}`, size: 10000 }], blocked: { prompt: `blockme please ${M}` },
        toolAllow: { file: `allowme-${M}.txt` }, toolDeny: { word: 'denyme', file: `denyme-${M}.txt` }, observed: ['session-start', 'turn-end'],
        retry: [{ event: 'Stop', reason: 'EXECUTABLE_NOT_FOUND', turns: 1 }] } },
    subs: [
      { mode: 'guard', kind: 'prompt', event: 'UserPromptSubmit', text: `{"prompt":"blockme please ${M}"}` },
      { mode: 'observe', kind: 'session-start', event: 'SessionStart', text: '{}' },
      { mode: 'observe', kind: 'turn-end', event: 'Stop', text: '{}' },
    ],
    native: [{ mode: 'native', kind: 'Stop', event: 'Stop', body: { stop_hook_active: false } }, { mode: 'native', kind: 'Stop', event: 'Stop', body: { stop_hook_active: true } }],
    schedule: [],
    requests: [{ file: '000', text: JSON.stringify({ input: [context] }) }, { file: '002', text: 'PROBE-DENY denyme relay refused: EXECUTABLE_NOT_FOUND: guard stop-guard Stop: missing' }],
    work: [`allowme-${M}.txt`], lifetimes: [], kills: [], survivors: [], reap: { status: 0, stdout: 'Reaped 0 agent(s).\n', stderr: '' },
  };
}

test('a run meeting every expectation passes, and each broken expectation fails its own check', async () => {
  // Break caught: a verdict that passes a clipped context, a leaked prompt, a looped retry or a reap incident.
  const { judgeRun } = await load('verdict.mjs');
  const good = judgeRun(passingRun());
  assert.equal(good.passed, true, JSON.stringify(good.checks.filter((c) => c.status !== 'passed')));
  const failing = (mutate) => { const run = passingRun(); mutate(run); return judgeRun(run).checks.filter((c) => c.status === 'failed').map((c) => c.name); };
  assert.deepEqual(failing((run) => { run.requests[0].text = run.requests[0].text.replace('c'.repeat(100), ''); }), ['context SessionStart']);
  assert.deepEqual(failing((run) => { run.requests.push({ file: '003', text: `blockme please ${run.meta.marker}` }); }), ['prompt blocked']);
  assert.deepEqual(failing((run) => { run.work = []; }), ['tool allowed']);
  assert.deepEqual(failing((run) => { run.requests[1].text = 'relay refused: EXECUTABLE_NOT_FOUND: guard stop-guard Stop: missing'; }), ['tool denied']);
  assert.deepEqual(failing((run) => { run.work.push(`denyme-${run.meta.marker}.txt`); }), ['tool denied']);
  assert.deepEqual(failing((run) => { run.requests[1].text = run.requests[1].text.replace(' Stop:', ' SubagentStop:'); }), ['retry Stop']);
  assert.deepEqual(failing((run) => { run.subs.pop(); }), ['observers']);
  assert.deepEqual(failing((run) => { run.native.push({ mode: 'native', kind: 'Stop', event: 'Stop', body: { stop_hook_active: true } }); }), ['retry Stop']);
  assert.deepEqual(failing((run) => { run.meta.relay.dirty = true; }), ['relay-clean']);
  assert.deepEqual(failing((run) => { run.reap.stderr = 'CLEANUP_INCIDENT: x.json surviving group, operator cleanup required\n'; }), ['cleanup']);
  assert.deepEqual(failing((run) => { run.survivors = [{ pid: 1, argv: [] }]; }), ['cleanup']);
});

test('outer-failure checks record the harness behaviour and fail on a subscriber that outlives the bound', async () => {
  // Break caught: Codex's timeout kills relay's whole process group; orphaned subscribers must fail containment, not pass.
  const { judgeRun } = await load('verdict.mjs');
  const run = { ...passingRun(), subs: [{ mode: 'hang', kind: 'prompt', event: 'UserPromptSubmit', text: '{}' }], native: [], requests: [], work: ['outer-x.txt'] };
  run.meta = { ...run.meta, expect: { outer: { mode: 'timeout', file: 'outer-x.txt', events: ['UserPromptSubmit'], maxLifetimeMs: 5000 } } };
  run.lifetimes = [{ pid: 9, args: ['hang', '30'], firstSeen: 0, lastSeen: 2000 }];
  const contained = judgeRun(run);
  assert.equal(contained.passed, true, JSON.stringify(contained.checks));
  assert.equal(contained.findings.outerFailure.behaviour, 'proceeds: the guarded tool call ran');
  run.lifetimes = [{ pid: 9, args: ['hang', '30'], firstSeen: 0, lastSeen: 30000 }];
  assert.deepEqual(judgeRun(run).checks.filter((c) => c.status === 'failed').map((c) => c.name), ['outer timeout containment']);
});

test('loadRun parses record names and keeps only model requests that carry tools', async (t) => {
  // Break caught: counting title or token-count requests as model turns breaks the exact-request and retry checks.
  const { loadRun } = await load('verdict.mjs');
  const run = scratch(t);
  for (const name of ['subs', 'native', 'requests', 'work']) mkdirSync(join(run, name));
  writeFileSync(join(run, 'probe.json'), JSON.stringify({ harness: 'codex', expect: {} }));
  writeFileSync(join(run, 'subs/1700000000000-42-observe-child-stop-SubagentStop.json'), '{"event":{}}');
  writeFileSync(join(run, 'subs/1700000000001-43-observe-needs-input-Notification:idle_prompt.json'), '{}');
  writeFileSync(join(run, 'subs/not-a-record.txt'), 'x');
  writeFileSync(join(run, 'requests/000-responses.json'), JSON.stringify({ tools: [{ name: 'exec_command' }], input: [] }));
  writeFileSync(join(run, 'requests/001-responses.json'), JSON.stringify({ tools: [], input: [] }));
  writeFileSync(join(run, 'requests/002-POST_v1_messages_count_tokens.json'), JSON.stringify({ tools: [{ name: 'Bash' }] }));
  const loaded = loadRun(run);
  assert.deepEqual(loaded.subs.map(({ mode, kind, event, pid }) => ({ mode, kind, event, pid })),
    [{ mode: 'observe', kind: 'child-stop', event: 'SubagentStop', pid: 42 }, { mode: 'observe', kind: 'needs-input', event: 'Notification:idle_prompt', pid: 43 }]);
  assert.deepEqual(loaded.requests.map((request) => request.file), ['000-responses.json']);
  assert.equal(loaded.survivors, null);
});

test('probe settings are the installer bindings, with optional harness timeouts and native groups', async () => {
  // Break caught: hand-written hook entries can drift from what relay install writes, so the probe tests another shape.
  const { hookSettings } = await load('cli.mjs');
  const { planHooks, selectBindings } = await import(pathToFileURL(join(root, 'src/install/hooks.js')).href);
  const base = { planHooks, selectBindings, harness: 'codex', node: '/usr/bin/node', relayBin: '/r/bin/relay.js', subscribersPath: '/r/cfg/subscribers.json' };
  const installed = hookSettings(base);
  assert.deepEqual(Object.keys(installed.hooks).sort(), selectBindings('codex').map((binding) => binding.event).sort());
  assert.equal(installed.hooks.SessionEnd[0].hooks[0].timeout, 3);
  assert.match(installed.hooks.Stop[0].hooks[0].command, /^'\/usr\/bin\/node' '\/r\/bin\/relay\.js' hook --harness codex --outer-ms 600000 --subscribers '\/r\/cfg\/subscribers\.json' Stop$/);
  const lowered = hookSettings({ ...base, timeoutSeconds: 3, natives: { Stop: [{ command: 'rec Stop' }] } });
  assert.deepEqual(lowered.hooks.Stop.map((group) => [group.hooks[0].command.endsWith('Stop'), group.hooks[0].timeout]), [[true, 3], [true, 30]]);
  assert.deepEqual(hookSettings({ ...base, relay: false, natives: { PreToolUse: [{ matcher: '*', command: 'sleep a' }] } }),
    { hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'sleep a', timeout: 30 }] }] } });
});

test('the loopback check reads interface names from /proc/net/dev', async () => {
  // Break caught: a run outside an unshared network namespace could reach a real model endpoint.
  const { interfaces } = await load('cli.mjs');
  const header = 'Inter-|   Receive\n face |bytes    packets\n';
  assert.deepEqual(interfaces(`${header}    lo: 0 0\n`), ['lo']);
  assert.deepEqual(interfaces(`${header}    lo: 0 0\n  eth0: 1 2\n`), ['lo', 'eth0']);
});

test('the Codex reply program routes a stop refusal by the prompt before the hook prompt', async () => {
  // Break caught: Codex returns a Stop refusal as a <hook_prompt> user message; routing on it skipped the retry answer.
  const { router } = await load('codex.mjs');
  const route = router({ marker: 'm1' }, {});
  const text = (events) => events.find((event) => event.item?.type === 'message')?.item.content[0].text;
  const request = (userTexts) => ({ toolNames: [], functionCallOutputs: [], userTexts });
  assert.equal(text(route(request(['probe stop retry m1']), { input: [{ content: 'probe stop retry m1' }] })), 'first answer');
  const refusal = '<hook_prompt hook_run_id="stop:8">relay refused: EXECUTABLE_NOT_FOUND: guard stop-guard Stop</hook_prompt>';
  assert.equal(text(route(request(['probe stop retry m1', refusal]), { input: [{ content: refusal }] })), 'second answer after the refused stop');
  assert.equal(text(route(request(['CHILD-TASK m1: reply and stop', refusal]), { input: [{ content: refusal }] })), 'child second answer');
});

test('a spilled context counts only when its own marker heads the harness preview', async () => {
  // Break caught: another hook's spill preview in the same request reported a truncated context as spilled.
  const { judgeRun } = await load('verdict.mjs');
  const run = { ...passingRun(), native: [], subs: [], work: [] };
  run.meta = { ...run.meta, expect: { contexts: [{ label: 'SessionStart', marker: 'SSx', size: 10000, observe: true }, { label: 'UserPromptSubmit', marker: 'UPSx', size: 50, observe: true }] } };
  const ups = `BEGIN-UPSx ${'c'.repeat(50 - 'BEGIN-UPSx '.length - ' END-UPSx'.length)} END-UPSx`;
  run.requests = [{ file: '000', text: JSON.stringify({ input: [`BEGIN-SSx cccc…2521 tokens truncated…cccc END-SSx\n\nFull hook output saved to: /tmp/hook_outputs/t/1.txt`, ups] }) }];
  const findings = judgeRun(run).findings;
  assert.equal(findings.SessionStartContext.outcome, 'spilled');
  assert.equal(findings.UserPromptSubmitContext.outcome, 'intact');
  assert.equal(findings.UserPromptSubmitContext.spilledRequests, 0);
  run.requests = [{ file: '000', text: `BEGIN-SSx cccc END-SSx then BEGIN-UPSx cc Full hook output saved to: /tmp/x` }];
  assert.equal(judgeRun(run).findings.SessionStartContext.outcome, 'missing');
});

test('the survivor scan takes only run programs naming a path inside the run, never readers, siblings or ancestors', async (t) => {
  // Break caught: a substring match SIGKILLed the runner's launchers, a tail on a run file and a run with a longer name.
  const { scanProcesses, ownedByRun } = await load('cli.mjs');
  const proc = scratch(t), root = '/runs/codex-delivery-1', SUB = '/repo/scripts/hook-qualification/probes/subscriber.mjs';
  const add = (pid, ppid, argv) => { mkdirSync(join(proc, String(pid))); writeFileSync(join(proc, String(pid), 'cmdline'), `${argv.join('\0')}\0`); writeFileSync(join(proc, String(pid), 'stat'), `${pid} (x y) S ${ppid} 1`); };
  add(10, 1, ['timeout', '400', 'bwrap', 'node', 'cli.mjs', 'run', '--output', root]);
  add(11, 10, ['node', 'cli.mjs', 'run', '--output', root]);
  add(20, 1, ['node', SUB, `${root}/subs`, 'hang', '30']);
  add(21, 1, ['tail', '-f', `${root}/driver.log`]);
  add(22, 1, ['node', SUB, '/runs/codex-delivery-10/subs', 'hang', '30']);
  add(23, 1, ['tee', `${root}.log`]);
  add(24, 1, ['less', `${root}/bin/relay-probe-quick`]);
  add(25, 1, ['grep', 'x', SUB, `${root}/subs/a.json`]);
  add(26, 1, ['/bin/sh', `${root}/bin/relay-probe-quick`, 'session-end-SessionEnd']);
  const programs = [SUB, `${root}/bin/relay-probe-quick`];
  const found = scanProcesses((argv) => ownedByRun(argv, { root, programs }), { proc, self: 11, parent: 10 });
  assert.deepEqual(found.map((entry) => entry.pid).sort(), [20]);
  assert.equal(ownedByRun(['/bin/sh', `${root}/bin/relay-probe-quick`, 'session-end-SessionEnd'], { root, programs }), false);
  assert.equal(ownedByRun(['/bin/sh', `${root}/bin/relay-probe-quick`, `${root}/subs`], { root, programs }), true);
});
