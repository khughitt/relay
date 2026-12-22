import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { root, load, scratch, sub, passingRun } from '../../fixtures/qualification-probes.js';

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

test('a print-mode probe runs its -p turns through the print driver, resuming the first session, and records the mode', async (t) => {
  // Break caught: the contract probe's print column needs delivery, stop-retry and outer-failure runs without a terminal.
  const path = scratch(t), fake = join(path, 'fake-claude.mjs');
  writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.336-rc.1 (Claude Code)'); process.exit(0); }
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
if (argv.includes('--version')) { console.log('codex-cli 0.177.3-alpha.1'); process.exit(0); }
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

test('a probe refuses a harness whose --version names no version', async (t) => {
  // Break caught: a record whose version is a stray word matches no pin and reads as an unknown cell.
  const path = scratch(t), fake = join(path, 'fake-harness.mjs');
  writeFileSync(fake, "#!/usr/bin/env node\nconsole.log('development build');\n", { mode: 0o755 });
  const { runProbe } = await load('cli.mjs');
  for (const [harness, name] of [['claude-code', 'claude'], ['codex', 'codex']]) {
    await assert.rejects(runProbe({ harness, probe: 'delivery', output: join(path, name), mode: 'print', harnessBin: fake, network: () => ['lo'] }),
      new RegExp(`${name} --version printed no version: development build`));
  }
});
