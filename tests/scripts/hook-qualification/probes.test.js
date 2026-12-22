import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, constants, copyFileSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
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
  // A guard given a size allows with that much context, and its refusal carries none.
  const allowed = JSON.parse(sub(logs, ['guard', 'denyme', '10000', 'PREabc'], envelope('harmless')).stdout);
  assert.deepEqual([allowed.decision, allowed.context.length], ['allow', 10000]);
  assert.match(allowed.context, /^BEGIN-PREabc c+ END-PREabc$/);
  assert.deepEqual(Object.keys(JSON.parse(sub(logs, ['guard', 'denyme', '10000', 'PREabc'], envelope('denyme')).stdout)), ['decision', 'reason']);
  const notice = JSON.parse(sub(logs, ['notice', '10000', 'SSabc'], envelope('x')).stdout).context;
  assert.equal(notice.length, 10000);
  assert.match(notice, /^BEGIN-SSabc c+ END-SSabc$/);
  assert.equal(sub(logs, ['native', 'Stop'], JSON.stringify({ hook_event_name: 'Stop', stop_hook_active: true })).status, 0);
  const files = readdirSync(logs);
  assert.equal(files.filter((file) => /-guard-prompt-UserPromptSubmit\.json$/.test(file)).length, 4);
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
    work: [`allowme-${M}.txt`], lifetimes: [], kills: [], survivors: [], reap: { status: 0, stdout: 'Reaped 0 agent(s).\n', stderr: '' }, children: {},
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

/** An outer-timeout run: one hanging subscriber per event, each seen for the given time. */
function outerRun(hangs, extra = {}) {
  const events = [...hangs.map(({ event }) => event), 'SessionEnd'];
  const run = { ...passingRun(), native: [], requests: [], work: ['outer-x.txt'],
    subs: [...hangs.map(({ event, pid }) => ({ pid, mode: 'hang', kind: 'k', event, text: '{}' })), { pid: 90, mode: 'observe', kind: 'session-end', event: 'SessionEnd', text: '{}' }],
    lifetimes: hangs.map(({ pid, ms }) => ({ pid, args: ['hang', '30'], firstSeen: 1000, lastSeen: 1000 + ms })), ...extra };
  run.meta = { ...run.meta, expect: { outer: { mode: 'timeout', file: 'outer-x.txt', events, maxLifetimeMs: 5000 } } };
  return run;
}
const incident = (nonce) => ({ status: 0, stdout: '', stderr: `CLEANUP_INCIDENT: ${nonce}.json surviving group, operator cleanup required retained\n` });

test('outer-failure findings give each event its own lifetime, survivors and reap incidents', async () => {
  // Break caught: a run-wide figure marks every event of a run with one event's hang, and a quick observer as hung.
  const { judgeRun } = await load('verdict.mjs');
  const run = outerRun([{ event: 'PreToolUse', pid: 11, ms: 29900 }, { event: 'Stop', pid: 12, ms: 2000 }],
    { survivors: [{ pid: 11, argv: [] }], reap: incident('n1'), children: { n1: 11 } });
  const found = judgeRun(run).findings.outerFailure;
  assert.deepEqual(found.events.PreToolUse, { exercised: true, longestMs: 29900, unmeasured: 0, survivors: 1, incidents: 1 });
  assert.deepEqual(found.events.Stop, { exercised: true, longestMs: 2000, unmeasured: 0, survivors: 0, incidents: 0 });
  assert.deepEqual(found.events.SessionEnd, { exercised: false, longestMs: null, unmeasured: 0, survivors: 0, incidents: 0 });
  assert.equal(found.boundMs, 5000);
  assert.deepEqual(found.unattributed, []);
  assert.deepEqual(found.unrecorded, []);
});

test('an outer-failure event with a hanging subscriber and no delivered kill is not exercised in kill mode', async () => {
  // Break caught: a subscriber the watcher never killed passing as a contained kill.
  const { judgeRun } = await load('verdict.mjs');
  const run = outerRun([{ event: 'PreToolUse', pid: 11, ms: 1100 }, { event: 'Stop', pid: 12, ms: 1100 }], { kills: [{ at: 1, pid: 5, event: 'Stop' }, { at: 2, pid: 6, event: 'Notification:idle_prompt' }] });
  run.meta.expect.outer.mode = 'kill';
  run.subs.push({ pid: 13, mode: 'hang', kind: 'needs-input', event: 'Notification:idle_prompt', text: '{}' });
  run.lifetimes.push({ pid: 13, args: ['hang', '30'], firstSeen: 0, lastSeen: 900 });
  const { events } = judgeRun(run).findings.outerFailure;
  assert.deepEqual([events.PreToolUse.exercised, events.Stop.exercised, events['Notification:idle_prompt'].exercised], [false, true, true]);
  assert.equal(events.Notification, undefined, 'each Notification matcher has its own entry');
});

test('outer-failure evidence that maps to no event, or is missing, is named and never silently dropped', async () => {
  // Break caught: a survivor or incident of no known subscriber, or an absent record, letting every event pass.
  const { judgeRun } = await load('verdict.mjs');
  const one = [{ event: 'Stop', pid: 12, ms: 2000 }];
  const found = (extra) => judgeRun(outerRun(one, extra)).findings.outerFailure;
  assert.deepEqual(found({ survivors: [{ pid: 77, argv: ['relay'] }] }).unattributed, ['survivor pid 77']);
  assert.deepEqual(found({ reap: incident('n2') }).unattributed, ['reap incident n2']);
  const unreadable = { status: 0, stdout: '', stderr: 'CLEANUP_INCIDENT: ownership records unreadable: EACCES\n' };
  assert.deepEqual(found({ reap: unreadable }).unattributed, ['CLEANUP_INCIDENT: ownership records unreadable: EACCES']);
  assert.deepEqual(judgeRun(outerRun(one, { reap: unreadable })).checks.filter((c) => c.status === 'failed' && c.name === 'cleanup').length, 1);
  assert.deepEqual(found({ survivors: null }).unrecorded, ['survivor scan']);
  assert.deepEqual(found({ reap: null }).unrecorded, ['relay reap']);
  assert.deepEqual(found({ reap: { status: 1, stdout: '', stderr: 'boom' } }).unrecorded, ['relay reap']);
  assert.deepEqual(found({ lifetimes: null }).unrecorded, ['process lifetimes']);
  assert.equal(found({ lifetimes: [] }).events.Stop.unmeasured, 1);
});

test('a subscriber the run cannot place by record never lets another event pass', async () => {
  // Break caught: an over-bound process with no usable record dropped, leaving every recorded event contained.
  const { judgeRun } = await load('verdict.mjs');
  const found = (mutate) => { const run = outerRun([{ event: 'Stop', pid: 12, ms: 2000 }]); mutate(run); return judgeRun(run).findings.outerFailure; };
  const extra = (ms) => (run) => run.lifetimes.push({ pid: 66, args: ['hang', '30'], firstSeen: 0, lastSeen: ms });
  assert.deepEqual(found(extra(29900)).unattributed, ['unrecorded subscriber pid 66 lived 29900 ms']);
  assert.deepEqual(found(extra(900)).unrecorded, ['record for subscriber pid 66']);
  const unparsed = found((run) => {
    run.subs.push({ pid: 66, mode: 'hang', kind: 'none', event: 'none', text: '' });
    extra(29900)(run);
    Object.assign(run, { survivors: [{ pid: 66, argv: [] }], reap: incident('n9'), children: { n9: 66 } });
  });
  assert.equal(unparsed.events.none, undefined);
  assert.deepEqual(unparsed.unattributed, ['survivor pid 66', 'reap incident n9', 'unrecorded subscriber pid 66 lived 29900 ms']);
});

test('a child record reap neither removed nor reported means the reap evidence is missing', async () => {
  // Break caught: relay reap stops at its scan limit, exits 0 and prints nothing about the records it never read.
  const { judgeRun } = await load('verdict.mjs');
  const found = (extra) => judgeRun(outerRun([{ event: 'Stop', pid: 12, ms: 2000 }], extra)).findings.outerFailure;
  assert.deepEqual(found({ children: { n3: 12 } }).unrecorded, ['relay reap']);
  assert.deepEqual(found({ children: { n3: null } }).unrecorded, ['relay reap']);
  assert.deepEqual(found({ children: { n1: 12 }, reap: incident('n1') }).unrecorded, []);
});

test('outer-failure findings take the bound from the run and a kill only from its own matcher', async () => {
  // Break caught: a fixed 5000 ms bound loosening kill mode, or an idle_prompt kill counted for permission_prompt.
  const { judgeRun } = await load('verdict.mjs');
  const run = outerRun([{ event: 'Notification:idle_prompt', pid: 11, ms: 900 }, { event: 'Notification:permission_prompt', pid: 12, ms: 900 }],
    { kills: [{ at: 1, pid: 5, event: 'Notification:idle_prompt' }] });
  Object.assign(run.meta.expect.outer, { mode: 'kill', maxLifetimeMs: 3000 });
  const found = judgeRun(run).findings.outerFailure;
  assert.equal(found.boundMs, 3000);
  assert.deepEqual([found.events['Notification:idle_prompt'].exercised, found.events['Notification:permission_prompt'].exercised], [true, false]);
});

test('every outer-failure subscriber that hangs outlives the harness timeout and relay\'s kill, in both harnesses', async () => {
  // Break caught: a hang shorter than a kill point would count an event as exercised when nothing had to contain it.
  for (const harness of ['claude', 'codex']) {
    const { PROBES } = await load(`${harness}.mjs`);
    for (const mode of ['timeout', 'kill']) {
      const probe = PROBES[`outer-${mode}`];
      const hanging = probe.subscribers({ marker: 'm' }).filter((spec) => spec.mode[0] === 'hang');
      assert.ok(hanging.length > 0, `${harness} ${mode}`);
      for (const spec of hanging) {
        assert.ok(Number(spec.mode[1]) * 1000 > spec.timeoutMs, `${harness} ${mode} ${spec.name} sleeps past its timeoutMs`);
        assert.ok(spec.timeoutMs > (probe.harnessTimeoutSeconds ?? 0) * 1000 && spec.timeoutMs > (probe.killAfterMs ?? 0), `${harness} ${mode} ${spec.name} outlasts the outer failure`);
      }
    }
  }
});

test('loadRun parses record names and keeps only model requests that carry tools', async (t) => {
  // Break caught: counting title or token-count requests as model turns breaks the exact-request and retry checks.
  const { loadRun } = await load('verdict.mjs');
  const run = scratch(t);
  for (const name of ['subs', 'native', 'requests', 'work', 'state/children']) mkdirSync(join(run, name), { recursive: true });
  writeFileSync(join(run, 'probe.json'), JSON.stringify({ harness: 'codex', expect: {} }));
  writeFileSync(join(run, 'state/children/n1.json'), JSON.stringify({ nonce: 'n1', child: { pid: 42 } }));
  writeFileSync(join(run, 'state/children/n2.json'), JSON.stringify({ nonce: 'n2' }));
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
  assert.deepEqual(loaded.children, { n1: 42, n2: null });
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

// ---- the addressed Stop donor bundle ----

// A stand-in for hq's renderer: the donor's Stop owners at a given home, then the addressed guard.
const RENDERER = `import json, sys
args = dict(zip(sys.argv[1::2], sys.argv[2::2]))
home, relay_bin = args["--home"], args["--relay-bin-dir"]
template = json.load(open(__file__.rsplit("/", 2)[0] + "/relay/subscribers.donor-2.template.json"))
subs = [{**s, "argv": [part.replace("@HOME@", home) for part in s["argv"]]} for s in template["subscribers"]]
subs.append({"name": "addressed-delivery", "purpose": "addressed-delivery", "role": "guard", "harnesses": ["claude-code"],
  "kinds": ["turn-end"], "nativeEvents": ["Stop"], "argv": ["relay", "addressed", "stop"], "timeoutMs": 750})
json.dump({"schema": 3, "searchPath": [relay_bin, home + "/.local/bin", home + "/bin", home + "/.cargo/bin", "/usr/bin", "/bin"], "subscribers": subs}, sys.stdout, indent=2)
`;
const DONOR_TEMPLATE = { schema: 2, subscribers: [
  { name: 'familiar', role: 'observer', registry: 'snapshot', harnesses: ['claude-code', 'codex'], kinds: ['session-start', 'turn-end'], argv: ['env', '@HOME@/d/familiar/bin/familiar', 'observe'], timeoutMs: 2000 },
  { name: 'tasks-halt-notice', role: 'notice', harnesses: ['claude-code'], kinds: ['session-start'], argv: ['tasks', 'hook', 'halt-notice'], timeoutMs: 1000 },
  { name: 'tasks-claim-guard', role: 'guard', harnesses: ['claude-code'], kinds: ['turn-end'], argv: ['tasks', 'hook', 'claim-guard'], timeoutMs: 12000 },
  { name: 'harness-state-refresh', role: 'observer', registry: 'occurrence', harnesses: ['claude-code', 'codex'], kinds: ['turn-end'], argv: ['harness-state-refresh'], timeoutMs: 6000 },
] };
function gitRepo(path, files) {
  const env = { PATH: '/usr/bin:/bin', HOME: path, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => { const r = spawnSync('git', ['-C', path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { encoding: 'utf8', env }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  mkdirSync(path, { recursive: true });
  git('init', '--quiet');
  assert.equal(git('rev-parse', '--show-toplevel'), path);
  assert.equal(git('rev-parse', '--absolute-git-dir'), join(path, '.git'));
  for (const [file, text, mode] of files) { mkdirSync(dirname(join(path, file)), { recursive: true }); writeFileSync(join(path, file), text, { mode: mode ?? 0o644 }); }
  git('add', '-A'); git('commit', '--quiet', '-m', 'fixture');
  return { git, commit: git('rev-parse', 'HEAD') };
}
const program = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, `#!/bin/sh\n${text}\n`, { mode: 0o755 }); return path; };

function donorInputs(t) {
  const base = realpathSync(scratch(t));
  const hq = join(base, 'hq'), familiar = join(base, 'familiar'), relay = join(base, 'relay');
  const hqRepo = gitRepo(hq, [['scripts/addressed-stop-candidate.py', RENDERER], ['relay/subscribers.donor-2.template.json', `${JSON.stringify(DONOR_TEMPLATE, null, 2)}\n`],
    ['harnesses/hook-routes.toml', 'search_path = []\n'], ['.githooks/harness-state-refresh', '#!/bin/sh\ncat >/dev/null\n', 0o755],
    ['justfile', 'setup:\n    git config core.hooksPath .githooks\n    mkdir -p local/codex/rules\n'], ['.gitignore', 'local/\n']]);
  const familiarRepo = gitRepo(familiar, [['bin/familiar', '#!/usr/bin/env node\n', 0o755], ['package.json', '{"name":"familiar"}\n'], ['package-lock.json', '{}\n'], ['.gitignore', 'node_modules\n']]);
  mkdirSync(join(familiar, 'node_modules'), { recursive: true }); writeFileSync(join(familiar, 'node_modules', '.package-lock.json'), '{"packages":{}}\n');
  const relayRepo = gitRepo(relay, [['bin/relay.js', '// relay\n'], ['src/index.js', 'export {};\n'], ['scripts/hook-qualification/run.mjs', '// runner\n'], ['package.json', '{}\n']]);
  const inputs = { relay, hq, renderer: hq, refresh: hq, familiar, node: process.execPath, ownerNode: process.execPath,
    claude: program(join(base, 'claude', 'versions', '2.1.999'), 'echo "2.1.999 (Claude Code)"'),
    tasks: program(join(base, 'cargo', 'tasks'), '[ "$1" = --version ] && echo "tasks 9.9.9"') };
  return { base, inputs, hqRepo, familiarRepo, relayRepo, output: join(base, 'bundle') };
}

test('a donor bundle pins every input and renders the four Stop subscribers at the sandbox paths', async (t) => {
  const { prepareDonorBundle, checkDonorBundle, DONOR_OUTER_MS } = await load('donor-bundle.mjs');
  const f = donorInputs(t);
  const manifest = prepareDonorBundle(f.inputs, f.output);
  assert.equal(manifest.identity.candidate.commit, f.relayRepo.commit);
  assert.equal(manifest.identity.renderer.commit, f.hqRepo.commit);
  assert.equal(manifest.identity.owners.familiar.commit, f.familiarRepo.commit);
  assert.match(manifest.identity.owners['tasks-claim-guard'].version, /tasks 9\.9\.9/);
  assert.match(manifest.identity.claude.version, /2\.1\.999/);
  const config = JSON.parse(readFileSync(join(f.output, manifest.config.path), 'utf8'));
  assert.equal(manifest.config.sha256, createHash('sha256').update(readFileSync(join(f.output, manifest.config.path))).digest('hex'));
  assert.deepEqual(manifest.config.stop, ['familiar', 'tasks-claim-guard', 'harness-state-refresh', 'addressed-delivery']);
  assert.equal(config.searchPath[0], '/evidence/run/bin');
  assert.deepEqual(config.subscribers.find((s) => s.name === 'familiar').argv, ['env', '/owners/d/familiar/bin/familiar', 'observe']);
  assert.equal(manifest.config.outerMs, DONOR_OUTER_MS);
  assert.ok(manifest.config.admittedMs >= 23000, `admits the owner limits (${manifest.config.admittedMs})`);
  assert.equal(readFileSync(join(f.output, 'fixture', 'hq', '.githooks', 'harness-state-refresh'), 'utf8'), '#!/bin/sh\ncat >/dev/null\n');
  // The refresh owner's checkout is set up by its own recipe, inside the clone only.
  assert.ok(statSync(join(f.output, 'fixture', 'hq', 'local', 'codex', 'rules')).isDirectory());
  assert.equal(spawnSync('git', ['-C', join(f.output, 'fixture', 'hq'), 'config', 'core.hooksPath'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).stdout.trim(), '.githooks');
  assert.equal(spawnSync('git', ['-C', f.inputs.hq, 'config', 'core.hooksPath'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).status, 1, 'the source checkout is untouched');
  assert.deepEqual(checkDonorBundle(f.output).identity, manifest.identity);
  assert.throws(() => prepareDonorBundle(f.inputs, f.output), /new bundle directory/);
});

test('a donor bundle refuses at preparation and at launch when any pinned input is missing or changed', async (t) => {
  const { prepareDonorBundle, checkDonorBundle } = await load('donor-bundle.mjs');
  const dirty = donorInputs(t);
  writeFileSync(join(dirty.inputs.familiar, 'bin', 'familiar'), '#!/usr/bin/env node\n// local edit\n');
  assert.throws(() => prepareDonorBundle(dirty.inputs, dirty.output), /familiar .*uncommitted/);
  const changes = [
    ['a newer tasks build', (f) => program(f.inputs.tasks, '[ "$1" = --version ] && echo "tasks 9.9.10"'), /owners\.tasks-claim-guard\.(sha256|version)/],
    ['a missing tasks binary', (f) => rmSync(f.inputs.tasks), /missing input tasks/],
    ['a newer familiar commit', (f) => { writeFileSync(join(f.inputs.familiar, 'package.json'), '{"name":"familiar","v":2}\n'); f.familiarRepo.git('commit', '-qam', 'newer'); }, /owners\.familiar\.commit/],
    ['changed familiar dependencies', (f) => writeFileSync(join(f.inputs.familiar, 'node_modules', '.package-lock.json'), '{"packages":{"x":{}}}\n'), /owners\.familiar\.dependencies/],
    ['another Claude Code', (f) => program(f.inputs.claude, 'echo "2.1.1000 (Claude Code)"'), /claude\.(sha256|version)/],
    ['a newer hq refresh', (f) => { writeFileSync(join(f.inputs.hq, '.githooks', 'harness-state-refresh'), '#!/bin/sh\nexit 0\n'); f.hqRepo.git('commit', '-qam', 'newer'); }, /renderer\.commit|refresh/],
    ['an edited rendered config', (f) => writeFileSync(join(f.output, 'fixture', 'stop.json'), '{}\n'), /config/],
    ['changed fixture state', (f) => writeFileSync(join(f.output, 'fixture', 'hq', 'extra'), 'x'), /fixture state/],
  ];
  for (const [name, change, pattern] of changes) {
    await t.test(name, (tt) => {
      const f = donorInputs(tt);
      prepareDonorBundle(f.inputs, f.output);
      change(f);
      assert.throws(() => checkDonorBundle(f.output), pattern);
    });
  }
});

test('a donor render without the exact four Stop subscribers, or that does not admit, is refused', async (t) => {
  const { prepareDonorBundle } = await load('donor-bundle.mjs');
  const cases = [
    ['an owner missing from Stop', (template) => ({ ...template, subscribers: template.subscribers.filter((s) => s.name !== 'harness-state-refresh') }), /Stop subscribers/],
    ['owner limits that cannot fit', (template) => ({ ...template, subscribers: template.subscribers.map((s) => s.name === 'tasks-claim-guard' ? { ...s, timeoutMs: 600000 } : s) }), /timeoutMs|budget|admit/],
  ];
  for (const [name, edit, pattern] of cases) {
    await t.test(name, (tt) => {
      const f = donorInputs(tt);
      writeFileSync(join(f.inputs.hq, 'relay', 'subscribers.donor-2.template.json'), `${JSON.stringify(edit(DONOR_TEMPLATE), null, 2)}\n`);
      f.hqRepo.git('commit', '-qam', 'edit');
      assert.throws(() => prepareDonorBundle(f.inputs, f.output), pattern);
    });
  }
});

const sandbox = join(dir, 'addressed-sandbox.mjs');
const hasBwrap = spawnSync('sh', ['-c', 'command -v bwrap'], { env: { PATH: '/usr/bin:/bin' } }).status === 0;
const sandboxed = (args) => spawnSync(process.execPath, [sandbox, ...args], { encoding: 'utf8', timeout: 60000, env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } });

test('the sandbox verifies the donor mounts even when the Tasks executable is in use', { skip: process.platform !== 'linux' || !hasBwrap }, async (t) => {
  const { prepareDonorBundle } = await load('donor-bundle.mjs');
  const f = donorInputs(t);
  copyFileSync('/usr/bin/sleep', f.inputs.tasks);
  prepareDonorBundle(f.inputs, f.output);

  const busy = spawn(f.inputs.tasks, ['60'], { stdio: 'ignore', env: { PATH: '/usr/bin:/bin', HOME: f.base } });
  const finished = once(busy, 'exit');
  try {
    await once(busy, 'spawn');
    assert.equal(realpathSync(`/proc/${busy.pid}/exe`), f.inputs.tasks);
    const r = sandboxed(['preflight', '--donor', f.output]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const report = JSON.parse(r.stdout.trim().split('\n').at(-1));
    assert.deepEqual(report.donor, { owners: 'read-only', config: 'read-only', refresh: '/evidence/donor/hq/.githooks/harness-state-refresh', fixture: 'writable', host: 'hidden' });
  } finally {
    busy.kill();
    await finished;
  }
});

test('the donor preflight identifies an inconclusive write probe by path and errno', { skip: process.platform !== 'linux' || !hasBwrap }, async (t) => {
  const { prepareDonorBundle } = await load('donor-bundle.mjs');
  const f = donorInputs(t);
  const familiarPackage = join(f.inputs.familiar, 'package.json');
  rmSync(familiarPackage);
  symlinkSync('missing-dir/package.json', familiarPackage);
  f.familiarRepo.git('add', 'package.json');
  f.familiarRepo.git('commit', '-qm', 'fixture with missing package target');
  prepareDonorBundle(f.inputs, f.output);

  const r = sandboxed(['preflight', '--donor', f.output]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /\/owners\/d\/familiar\/package\.json/);
  assert.match(r.stderr, /ENOENT/);
});

test('a donor run refuses before launch and leaves a durable verdict', async (t) => {
  const { prepareDonorBundle } = await load('donor-bundle.mjs');
  const cases = [
    ['a changed owner', (f) => program(f.inputs.tasks, '[ "$1" = --version ] && echo "tasks 9.9.10"'), /pinned input changed: owners\.tasks-claim-guard/],
    ['another candidate', () => {}, /bundle pins candidate .*, not this checkout/],
    ['no wall limit', () => {}, /--wall/, ['--wall']],
    ['a --claude path that does not exist', (f) => { f.claudeArg = join(f.base, 'no-such-claude'); }, /Claude Code binary/],
  ];
  for (const [name, change, pattern, drop = []] of cases) {
    await t.test(name, (tt) => {
      const f = donorInputs(tt);
      prepareDonorBundle(f.inputs, f.output);
      change(f);
      const out = join(f.base, 'evidence');
      const args = ['run', '--revision', 'f'.repeat(40), '--claude', f.claudeArg ?? f.inputs.claude, '--output', out, '--case', 'donor-delivery', '--donor', f.output, '--wall', '300']
        .filter((arg, i, all) => !drop.includes(arg) && !drop.includes(all[i - 1]));
      const r = sandboxed(args);
      assert.equal(r.status, 1, r.stdout);
      const verdict = JSON.parse(readFileSync(join(out, 'launch-refused.json'), 'utf8'));
      assert.equal(verdict.passed, false);
      assert.equal(verdict.scenario, 'donor-delivery');
      assert.match(verdict.reason, pattern);
      assert.deepEqual(readdirSync(out), ['launch-refused.json'], 'nothing ran');
    });
  }
});

test('the donor verdict needs a clean composition on every recipient Stop, familiar ownership and the real claim denial', async () => {
  const { judgeDonor, pilotVerdict } = await load('addressed-judge.mjs');
  const recipient = 'claude-code:11111111-1111-4111-8111-111111111111', sessionId = recipient.slice('claude-code:'.length);
  const stop = (retry, reply, diagnostics = []) => ({ session: recipient, event: 'Stop', retry, finished: { reply, diagnostics } });
  const familiar = { schema: 1, sessions: { [sessionId]: { sessionId, agentId: recipient, harness: 'claude-code' } } };
  const delivered = [stop(false, { decision: 'block', reason: 'get q' }), stop(true, { decision: 'allow' })];
  const facts = (over = {}) => ({ scenario: 'donor-delivery', stops: delivered, recipient, familiar, taskId: 'fx-abc123', refreshRan: true, ...over });
  assert.deepEqual(judgeDonor(facts()), { composition: true, familiarOwned: true, refreshRan: true, mandatory: null, passed: true });
  assert.equal(judgeDonor(facts({ refreshRan: false })).passed, false, 'refresh leaves its own record in the case clone');
  assert.equal(judgeDonor(facts({ stops: [stop(false, { decision: 'allow' }, ['SUBSCRIBER_FAILED: harness-state-refresh exited 1'])] })).composition, false);
  assert.equal(judgeDonor(facts({ stops: [stop(false, { decision: 'allow' }, ['familiar: ownership unproven'])] })).passed, false);
  assert.equal(judgeDonor(facts({ stops: [{ ...stop(false, null), finished: null }] })).composition, false, 'an unfinished Stop is not clean');
  assert.equal(judgeDonor(facts({ stops: [] })).composition, false, 'no Stop is no evidence');
  assert.equal(judgeDonor(facts({ stops: delivered.map((s) => ({ ...s, finished: { reply: s.finished.reply } })) })).composition, false, 'missing diagnostics are not clean');
  assert.equal(judgeDonor(facts({ familiar: null })).familiarOwned, false);
  assert.equal(judgeDonor(facts({ familiar: { sessions: { [sessionId]: { agentId: 'claude-code:other', harness: 'claude-code' } } } })).familiarOwned, false);
  // Competing: the first ordinary Stop is the real claim guard's denial, naming the held task.
  const competing = [stop(false, { decision: 'block', reason: 'This session holds fx-abc123; park or finish it.' }), stop(true, { decision: 'allow' }),
    stop(false, { decision: 'block', reason: 'get q' }), stop(true, { decision: 'allow' })];
  assert.equal(judgeDonor(facts({ scenario: 'donor-competing', stops: competing })).passed, true);
  assert.equal(judgeDonor(facts({ scenario: 'donor-competing', stops: [stop(false, { decision: 'block', reason: 'Fixture mandatory hold' }), ...competing.slice(1)] })).mandatory, false);
  // The case passes only when its flow's own proof and the donor evidence both pass.
  const proof = { firstBoundary: 'delivered', retryAllowed: true, receipt: true, preserved: true, passed: true };
  const clean = { failure: null, cleanupFailures: 0, casePassed: false };
  assert.equal(pilotVerdict('donor-delivery', proof, { ...clean, donor: judgeDonor(facts()) }).deliveryProof, true);
  assert.equal(pilotVerdict('donor-delivery', proof, { ...clean, donor: judgeDonor(facts({ familiar: null })) }).passed, false);
  assert.equal(pilotVerdict('donor-delivery', proof, { ...clean, donor: null }).passed, false);
  assert.equal(pilotVerdict('donor-competing', { ...proof, firstBoundary: 'missed', passed: false }, { ...clean, casePassed: true,
    donor: judgeDonor(facts({ scenario: 'donor-competing', stops: competing })) }).passed, true);
  assert.equal(pilotVerdict('delivery', proof, clean).passed, true, 'the one-guard cases are judged as before');
});

test('the traced hook command records the Stop around relay without loading the pilot driver or service', (t) => {
  // Break caught: a trace module that pulls in the driver makes every traced hook pay for the service, tmux and probe CLI.
  const path = scratch(t), log = join(path, 'modules.log'), config = join(path, 'subscribers.json');
  writeFileSync(config, '{"schema":3,"searchPath":[],"subscribers":[]}\n', { mode: 0o600 });
  const recorder = pathToFileURL(join(root, 'tests/fixtures/module-recorder.mjs')).href;
  const result = spawnSync(process.execPath, ['--import', recorder, join(dir, 'addressed-trace.mjs'), config, path, '20000', 'Stop', 'recipient'],
    { input: JSON.stringify({ session_id: 's', cwd: path, stop_hook_active: false }), encoding: 'utf8', timeout: 20000,
      env: { PATH: '/usr/bin:/bin', HOME: path, USER: 'relay-fixture', RELAY_STATE_DIR: join(path, 'state'), RELAY_MODULE_LOG: log } });
  assert.equal(result.status, 0, result.stderr);
  const records = (suffix) => readdirSync(path).filter((name) => name.endsWith(suffix)).map((name) => JSON.parse(readFileSync(join(path, name), 'utf8')));
  const [start] = records('.start.json'), [finish] = records('.finish.json');
  assert.deepEqual({ event: start.event, label: start.label, session: start.session, retry: start.retry },
    { event: 'Stop', label: 'recipient', session: 'claude-code:s', retry: false });
  assert.equal(finish.status, 0);
  assert.deepEqual(finish.reply, { decision: 'allow' });
  const loaded = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  assert.ok(loaded.some((url) => url.endsWith('/probes/addressed-judge.mjs')), 'the recorder saw the trace imports');
  for (const unrelated of ['/probes/addressed.mjs', '/probes/cli.mjs', '/live.mjs', '/src/serve/', '/src/index.js']) {
    assert.equal(loaded.some((url) => url.includes(unrelated)), false, `a traced hook must not load ${unrelated}`);
  }
});

test('a Stop trace keeps relay diagnostics and drops only the refusal reason relay also writes to stderr', async () => {
  const { relayDiagnostics } = await load('addressed-judge.mjs');
  const reason = 'This session holds fx-abc123.\nPark it or finish it.';
  assert.deepEqual(relayDiagnostics(`${reason}\n`, { decision: 'block', reason }, 2), []);
  assert.deepEqual(relayDiagnostics(`SUBSCRIBER_FAILED: familiar Stop exited 1\nfamiliar: ownership unproven\n${reason}\n`, { decision: 'block', reason }, 2),
    ['SUBSCRIBER_FAILED: familiar Stop exited 1', 'familiar: ownership unproven']);
  assert.deepEqual(relayDiagnostics(`${reason}\n`, { decision: 'allow' }, 0), reason.split('\n'), 'a reason-shaped line on an allowed Stop is a diagnostic');
  assert.deepEqual(relayDiagnostics('ADDRESSED_DELIVERY_FAILED: addressed-delivery Stop UNAVAILABLE\n', { decision: 'allow' }, 0), ['ADDRESSED_DELIVERY_FAILED: addressed-delivery Stop UNAVAILABLE']);
  assert.deepEqual(relayDiagnostics('', null, null), []);
  assert.equal(relayDiagnostics(`${'x'.repeat(900)}\n`.repeat(30), { decision: 'allow' }, 0).length, 20, 'bounded');
});

test('a judged competing case ends only after the recipient retry Stop that follows the later delivery finishes', async () => {
  const { laterRetryFinished, waitsForLaterRetry } = await load('addressed-judge.mjs');
  assert.equal(waitsForLaterRetry(true, undefined), true, 'plain donor-competing judges every recipient Stop');
  assert.equal(waitsForLaterRetry(true, 'service-late'), true);
  assert.equal(waitsForLaterRetry(false, 'service-late'), true);
  assert.equal(waitsForLaterRetry(false, undefined), false, 'the one-guard competing case is unchanged');
  const r = 'claude-code:recipient';
  const stop = (/** @type {number} */ started, /** @type {boolean} */ retry, /** @type {number|null} */ finished, session = r) =>
    ({ session, event: 'Stop', retry, started, finished: finished === null ? null : { finished } });
  const denied = stop(10, false, 11), retried = stop(12, true, 13), delivered = stop(20, false, 21);
  assert.equal(laterRetryFinished([denied, retried, delivered], r, 0), false, 'no retry after the delivery yet');
  assert.equal(laterRetryFinished([denied, retried, delivered, stop(22, true, null)], r, 0), false, 'a running retry is not finished');
  assert.equal(laterRetryFinished([denied, retried, delivered, stop(22, true, 23)], r, 0), true);
  assert.equal(laterRetryFinished([denied, retried, delivered, stop(22, true, 23, 'claude-code:sender')], r, 0), false, 'another session');
  assert.equal(laterRetryFinished([denied, retried], r, 0), false, 'no later Stop');
});

test('only the wired Stop carries the run binding; the other native events keep the pilot budget', async () => {
  const { hookOuterMs } = await load('addressed-judge.mjs');
  assert.equal(hookOuterMs('Stop', 600000), 600000, 'the donor Stop carries the deployed binding');
  for (const event of ['SessionStart', 'UserPromptSubmit', 'SessionEnd']) assert.equal(hookOuterMs(event, 600000), 20000, event);
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd']) assert.equal(hookOuterMs(event, 20000), 20000, `${event} in a one-guard case`);
});

test('a donor session home gets Familiar\'s own scheme and active theme from the pinned checkout', async (t) => {
  const { seedFamiliar } = await load('addressed-judge.mjs');
  const root = scratch(t), checkout = join(root, 'familiar'), home = join(root, 'home'), log = join(root, 'calls');
  mkdirSync(join(checkout, 'bin'), { recursive: true });
  mkdirSync(home);
  const launcher = join(checkout, 'bin', 'familiar');
  writeFileSync(launcher, `#!/bin/sh
printf '%s|%s\\n' "$HOME" "$*" >> ${JSON.stringify(log)}
[ -z "\${FAIL-}" ] || exit 3
mkdir -p "$HOME/.config/familiar"
`, { mode: 0o700 });
  const run = (/** @type {string} */ program, /** @type {string[]} */ args, /** @type {any} */ options) =>
    Promise.resolve({ code: spawnSync(program, args, { ...options, encoding: 'utf8' }).status });
  await seedFamiliar(home, launcher, run);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'),
    [`${home}|scheme set dark`, `${home}|theme add ${join(checkout, 'tests/fixtures/theme-pack')}`]);
  assert.equal(readFileSync(join(home, '.config/familiar/config.yaml'), 'utf8'), 'theme: fixture\n');
  mkdirSync(join(root, 'other'));
  const failing = (/** @type {string} */ program, /** @type {string[]} */ args, /** @type {any} */ options) => run(program, args, { ...options, env: { ...options.env, FAIL: '1' } });
  await assert.rejects(seedFamiliar(join(root, 'other'), launcher, failing), /fixture familiar scheme set failed/);
});

test('the combined donor faults require the exact denial, an untouched pending request and later native receipt', async () => {
  const { judgeDonor, pilotVerdict } = await load('addressed-judge.mjs');
  const recipient = 'claude-code:recipient', sender = 'claude-code:sender', id = 'question-id';
  const handle = { pid: 11, start: '2' }, taskId = 'fx-abc123', revision = 'pinned';
  const reason = 'The session holds fx-abc123. Park it or finish it.';
  const continuation = 'Inspect question-id';
  const route = { addressed: { sender: { agentId: sender }, recipient: { agentId: recipient, process: handle } } };
  const submitted = { id, seq: 1, updatedAt: 2, route, question: { id, body: { artifact: { revision } } } };
  const pending = { id, state: 'pending', seq: 1, route: { addressed: { ...route.addressed, attemptedAt: null, receivedAt: null } } };
  const received = { id, seq: 3, route: { addressed: { ...route.addressed, attemptedAt: 11, receivedAt: 14 } } };
  const answered = { id, seq: 4, state: 'answered', answer: { correlationId: id, from: { agentId: recipient },
    to: { agentId: sender }, body: { artifactRevision: revision } } };
  const stop = (started, retry, reply, diagnostics = []) => ({ session: recipient, handle, event: 'Stop', started, retry,
    finished: { reply, diagnostics, finished: started + 1 } });
  const familiar = { sessions: { recipient: { agentId: recipient, harness: 'claude-code' } } };
  const requests = [{ at: 5, messages: [reason] }, { at: 12, messages: [continuation] }];
  for (const [suffix, code] of [['service-absent', 'UNAVAILABLE'], ['service-late', 'DEADLINE'], ['subscriber-overrun', 'GUARD_FAILED']]) {
    const scenario = `donor-competing-${suffix}`;
    const first = stop(3, false, { decision: 'block', reason }, [`ADDRESSED_DELIVERY_FAILED: addressed-delivery Stop ${code}`]);
    const stops = [stop(16, true, { decision: 'allow' }), first, stop(10, false, { decision: 'block', reason: continuation }),
      stop(6, true, { decision: 'allow' })];
    const delivery = { submitted, pending, received, answered, requests, lateQuery: true };
    const facts = { scenario, stops, recipient, taskId, familiar, refreshRan: true, delivery };
    const checked = judgeDonor(facts);
    assert.equal(checked.passed, true, scenario);
    assert.equal(checked.combinedFailure, true);
    assert.equal(pilotVerdict(scenario, { firstBoundary: 'missed' }, {
      failure: null, cleanupFailures: 0, casePassed: true, donor: checked,
    }).passed, true);
    assert.equal(judgeDonor({ ...facts, stops: stops.map((s) => s === first ? { ...first,
      finished: { ...first.finished, diagnostics: [] } } : s) }).passed, false, 'the injected failure must be observed');
    assert.equal(judgeDonor({ ...facts, stops: stops.map((s) => s === first ? { ...first,
      finished: { ...first.finished, diagnostics: [...first.finished.diagnostics, 'CONTAINMENT_FAILED'] } } : s) }).passed, false);
    assert.equal(judgeDonor({ ...facts, delivery: { ...delivery, requests: [{ at: 5, messages: [taskId] }, requests[1]] } }).passed, false);
    assert.equal(judgeDonor({ ...facts, delivery: { ...delivery, pending: { ...pending, route: { addressed: {
      ...pending.route.addressed, attemptedAt: 4 } } } } }).passed, false, 'a failed Stop cannot record an attempt');
    assert.equal(judgeDonor({ ...facts, delivery: { ...delivery, requests: [requests[0]] } }).passed, false, 'later native receipt needs its own continuation');
    assert.equal(judgeDonor({ ...facts, delivery: { ...delivery, answered: null } }).passed, false);
    if (suffix === 'service-late') assert.equal(judgeDonor({ ...facts, delivery: { ...delivery, lateQuery: false } }).passed, false);
  }
});

test('a print-mode probe runs its -p turns through the print driver, resuming the first session, and records the mode', async (t) => {
  // Break caught: the contract probe's print column needs delivery, stop-retry and outer-failure runs without a terminal.
  const path = scratch(t), fake = join(path, 'fake-claude.mjs');
  writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.336 (Claude Code)'); process.exit(0); }
appendFileSync(join(process.env.HOME, 'argv.log'), JSON.stringify(argv) + '\\n');
process.stdout.write(JSON.stringify({ session_id: 'fake-print-session', is_error: argv.includes('--resume') }));
process.exit(argv.includes('--resume') ? 1 : 0);
`, { mode: 0o755 });
  const { runProbe } = await load('cli.mjs');
  const output = join(path, 'run');
  const verdict = await runProbe({ harness: 'claude-code', probe: 'delivery', output, mode: 'print', harnessBin: fake, network: () => ['lo'] });
  const record = JSON.parse(readFileSync(join(output, 'probe.json'), 'utf8'));
  assert.equal(JSON.parse(readFileSync(join(output, 'reap.json'), 'utf8')).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(output, 'cfg', 'reap.json'), 'utf8')),
    { schema: 3, searchPath: [], subscribers: [] });
  assert.equal(record.sessionMode, 'print');
  assert.equal(record.version, '2.1.336');
  const turns = readFileSync(join(output, 'home', 'argv.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(turns.length, 3);
  for (const turn of turns) {
    assert.equal(turn[0], '-p');
    assert.deepEqual(turn.slice(1, 7), ['--setting-sources', 'user', '--model', 'claude-haiku-5-5', '--allowedTools', 'Bash']);
  }
  assert.equal(turns[0].includes('--resume'), false);
  for (const turn of turns.slice(1)) assert.deepEqual(turn.slice(turn.indexOf('--resume'), turn.indexOf('--resume') + 2), ['--resume', 'fake-print-session']);
  assert.match(turns[1].at(-1), new RegExp(`^blockme please ${record.marker}$`));
  assert.equal(verdict.passed, false, 'a harness that fires no hooks delivers nothing');
  await assert.rejects(runProbe({ harness: 'claude-code', probe: 'schedule', output: join(path, 'schedule'), mode: 'print', harnessBin: fake, network: () => ['lo'] }),
    /the claude-code schedule probe has no print-mode program/);
});

test('in print mode the Codex reply program waits on the spawned child before ending the parent turn', async () => {
  // Break caught: codex exec ends the process when the parent turn ends, so a child the parent never waited on
  // is killed before SubagentStop fires; the interactive TUI keeps running, so it must not wait.
  const { router } = await load('codex.mjs');
  const text = (events) => events.find((event) => event.item?.type === 'message')?.item.content[0].text;
  const callOf = (events) => events.find((event) => event.item?.type === 'function_call')?.item;
  const tools = [{ name: 'spawn_agent', namespace: 'multi_agent_v1' }, { name: 'wait_agent', namespace: 'multi_agent_v1' }];
  const spawned = { callId: 'spawn-m1', output: JSON.stringify({ agent_id: 'agent-7', nickname: 'Gibbs' }) };
  const request = (outputs) => ({ toolNames: tools, functionCallOutputs: outputs, userTexts: ['probe child m1: spawn a child'] });
  const print = router({ marker: 'm1', mode: 'print' }, {});
  assert.equal(callOf(print(request([]), {})).name, 'spawn_agent');
  const wait = callOf(print(request([spawned]), {}));
  assert.deepEqual([wait.name, wait.namespace, JSON.parse(wait.arguments)], ['wait_agent', 'multi_agent_v1', { targets: ['agent-7'], timeout_ms: 120000 }]);
  assert.equal(text(print(request([spawned, { callId: 'wait-m1', output: '{}' }]), {})), 'parent spawn done');
  const interactive = router({ marker: 'm1', mode: 'interactive' }, {});
  assert.equal(text(interactive(request([spawned]), {})), 'parent spawn done');
});

test('in print mode the Codex reply program asks for an escalated command before the allowed one', async () => {
  // Break caught: codex exec rejects every approval request, so an escalated allow command never runs; the
  // print programs elicit PermissionRequest with a separate escalated command and run the allowed one unescalated.
  const { router } = await load('codex.mjs');
  const tools = [{ name: 'exec_command', namespace: null }];
  const callOf = (events) => events.find((event) => event.item?.type === 'function_call')?.item;
  const route = router({ marker: 'm1', mode: 'print' }, { ask: 'touch askme.txt', allow: 'touch allowme.txt', deny: 'touch denyme.txt' });
  const request = (ids) => ({ toolNames: tools, functionCallOutputs: ids.map((callId) => ({ callId, output: 'x' })), userTexts: ['probe one m1: run the allow command'] });
  assert.deepEqual(JSON.parse(callOf(route(request([]), {})).arguments), { cmd: 'touch askme.txt', sandbox_permissions: 'require_escalated', justification: 'probe' });
  assert.deepEqual(JSON.parse(callOf(route(request(['ask-m1']), {})).arguments), { cmd: 'touch allowme.txt' });
  assert.deepEqual(JSON.parse(callOf(route(request(['ask-m1', 'allow-m1']), {})).arguments), { cmd: 'touch denyme.txt' });
});

test('a Codex print-mode probe runs codex exec turns, resuming the first turn\'s thread, and records the mode', async (t) => {
  // Break caught: the contract probe's Codex print column needs delivery, stop-retry and outer-failure runs without a terminal.
  const path = scratch(t), fake = join(path, 'fake-codex.mjs');
  writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('codex-cli 0.177.3'); process.exit(0); }
appendFileSync(join(process.env.HOME, 'argv.log'), JSON.stringify(argv) + '\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'fake-thread' }));
process.exit(argv.at(-1).startsWith('blockme') ? 1 : 0);
`, { mode: 0o755 });
  const { runProbe } = await load('cli.mjs');
  const { PROBES } = await load('codex.mjs');
  assert.deepEqual(Object.keys(PROBES).filter((name) => PROBES[name].print), ['delivery', 'stop-retry', 'outer-timeout', 'outer-kill']);
  const output = join(path, 'run');
  const verdict = await runProbe({ harness: 'codex', probe: 'delivery', output, mode: 'print', harnessBin: fake, network: () => ['lo'] });
  const record = JSON.parse(readFileSync(join(output, 'probe.json'), 'utf8'));
  assert.equal(JSON.parse(readFileSync(join(output, 'reap.json'), 'utf8')).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(output, 'cfg', 'reap.json'), 'utf8')),
    { schema: 3, searchPath: [], subscribers: [] });
  assert.equal(record.sessionMode, 'print');
  assert.equal(record.version, '0.177.3');
  const turns = readFileSync(join(output, 'home', 'argv.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const flags = ['--json', '--dangerously-bypass-hook-trust', '--skip-git-repo-check'];
  assert.deepEqual(turns.map((turn) => turn.slice(0, -1)), [['exec', ...flags], ['exec', 'resume', ...flags, 'fake-thread'], ['exec', 'resume', ...flags, 'fake-thread']]);
  assert.match(turns[1].at(-1), new RegExp(`^blockme please ${record.marker}$`));
  assert.match(turns[2].at(-1), new RegExp(`^probe child ${record.marker}: spawn a child$`));
  assert.equal(verdict.passed, false, 'a harness that fires no hooks delivers nothing');
  await assert.rejects(runProbe({ harness: 'codex', probe: 'schedule', output: join(path, 'schedule'), mode: 'print', harnessBin: fake, network: () => ['lo'] }),
    /the codex schedule probe has no print-mode program/);
});

// ---- agy: environment, binary, capture shim, phases and the delivery probe ----

const CAPTURE = join(dir, 'agy-capture.mjs');
const FAKE_AGY = join(root, 'tests/fixtures/fake-agy.mjs');
const AGY_FIXTURES = join(root, 'tests/fixtures/agy');
const hasTmux = spawnSync('sh', ['-c', 'command -v tmux'], { env: { PATH: '/usr/bin:/bin' } }).status === 0;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** The model name the fake agy sends its main requests to; the stand-in never reads it. */
const MAIN_MODEL = 'gemini-fake-main';
// An ELF-headed file that is never executed: tests run the fake agy through runProbe's harnessExec instead.
const fakeElf = (path) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]), Buffer.from(' fake agy, never executed\n')]), { mode: 0o755 }); return path; };
const timelineOf = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const candidateRuntime = async () => {
  const [{ planHooks, selectBindings }, { validateSubscribers, budgetFor, checkBudget }] = await Promise.all([
    import(pathToFileURL(join(root, 'src/install/hooks.js')).href), import(pathToFileURL(join(root, 'src/subscribers.js')).href)]);
  return { planHooks, selectBindings, validateSubscribers, budgetFor, checkBudget };
};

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
