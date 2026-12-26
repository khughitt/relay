import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const decoder = join(root, 'scripts/hook-qualification/decode.mjs');
const workload = join(root, 'scripts/hook-qualification/workload.json');
const stopPayload = JSON.parse(readFileSync(join(root, 'tests/fixtures/hook-events/claude-code.Stop.input.json'), 'utf8'));

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-decode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const childEnv = (home) => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

function manifestAt(dir, payload, padField = []) {
  mkdirSync(join(dir, 'fixture', 'cwd'), { recursive: true });
  const file = join(dir, 'route-manifest.json');
  writeFileSync(file, JSON.stringify({ schema: 1, host: 'host-a', manifests: [{ harness: 'claude-code', event: payload.hook_event_name, fixture: 'fixture', payload, padField }] }));
  return file;
}

test('the runner exports one timed-input builder with the original cwd and padding', async () => {
  // Break caught: a copied decoder builder can drift from the payload the runner actually times.
  const { buildTimedInput } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/run.mjs')).href);
  assert.equal(typeof buildTimedInput, 'function');
  const base = '{"cwd":"/f/cwd","hook_event_name":"Stop","prompt":""}';
  const built = buildTimedInput({ payload: { hook_event_name: 'Stop' }, padField: ['prompt'] }, { fixture: '/f', payloadBytes: Buffer.byteLength(base) + 4 });
  assert.equal(built.cwd, '/f/cwd');
  assert.equal(built.input, '{"cwd":"/f/cwd","hook_event_name":"Stop","prompt":"xxxx"}');
  assert.equal(built.paddedBytes, 4);
  const explicit = buildTimedInput({ payload: { cwd: '/chosen', hook_event_name: 'Stop' } }, { fixture: '/f', payloadBytes: 1024 });
  assert.deepEqual(explicit, { cwd: '/chosen', input: '{"cwd":"/chosen","hook_event_name":"Stop"}', padField: [], paddedBytes: 0 });
});

test('decode.mjs rebuilds and normalizes the exact timed Stop payload', (t) => {
  // Break caught: decoding a placeholder cwd or a differently padded input produces the wrong row evidence.
  const dir = scratch(t);
  const payload = Object.fromEntries(Object.entries(stopPayload).filter(([key]) => key !== 'cwd'));
  const file = manifestAt(dir, payload, ['session_crons', 0, 'prompt']);
  const run = spawnSync(process.execPath, [decoder, '--candidate', root, '--workload', workload, file], { encoding: 'utf8', env: childEnv(dir) });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.schema, 1);
  assert.equal(report.results.length, 1);
  const result = report.results[0];
  assert.equal(result.host, 'host-a');
  assert.equal(result.event, 'Stop');
  const expectedCwd = join(dir, 'fixture', 'cwd');
  const expectedPadding = 1024 - Buffer.byteLength(JSON.stringify({ cwd: expectedCwd, ...payload,
    session_crons: [{ ...payload.session_crons[0], prompt: '' }] }));
  assert.ok(expectedPadding > 0);
  assert.equal(result.cwd, expectedCwd);
  assert.equal(result.bytes, 1024);
  assert.deepEqual(result.padField, ['session_crons', 0, 'prompt']);
  assert.equal(result.paddedBytes, expectedPadding);
  assert.equal(result.decoded.kind, 'turn-end');
  assert.equal(result.decoded.cwd, result.cwd);
  assert.deepEqual(result.decoded.identity, { status: 'valid', value: { agentId: 'claude-code:sess', sessionId: 'sess' } });
  assert.deepEqual(result.decoded.facts.stopHookActive, { status: 'valid', value: false });
  assert.equal(result.decoded.private.backgroundTasks.value.length, 2);
  assert.equal(result.decoded.private.sessionCrons.value[0].prompt.length, expectedPadding);
});

test('decode.mjs accepts the original prepared fixture when an archived manifest moved', (t) => {
  // Break caught: resolving only beside the copied manifest cannot reproduce the bytes timed at the original path.
  const dir = scratch(t);
  const payload = Object.fromEntries(Object.entries(stopPayload).filter(([key]) => key !== 'cwd'));
  const file = manifestAt(dir, payload);
  const original = join(dir, 'original-fixture');
  mkdirSync(join(original, 'cwd'), { recursive: true });
  const run = spawnSync(process.execPath, [decoder, '--candidate', root, '--workload', workload, `${file}=${original}`], { encoding: 'utf8', env: childEnv(dir) });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.equal(JSON.parse(run.stdout).results[0].cwd, join(original, 'cwd'));
});

test('decode.mjs reports an invalid padded SessionStart scratchpad directory without hiding it', (t) => {
  // Break caught: treating the deliberately invalid padded field as valid misstates the benchmark's decode path.
  const dir = scratch(t);
  const payload = { session_id: 'sess', hook_event_name: 'SessionStart', source: 'startup', model: 'claude-opus-5-5', transcript_path: '/home/u/s.jsonl', scratchpad_dir: '/scratch/sess' };
  const file = manifestAt(dir, payload, ['scratchpad_dir']);
  const run = spawnSync(process.execPath, [decoder, '--candidate', root, '--workload', workload, file], { encoding: 'utf8', env: childEnv(dir) });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout).results[0];
  assert.equal(result.decoded.kind, 'session-start');
  assert.equal(result.decoded.private.scratchpadDir.status, 'invalid');
  assert.equal(result.decoded.private.transcriptPath.status, 'valid');
  assert.equal(result.decoded.facts.model.status, 'valid');
});

// Live payload comparison for the six other routes: each shown case decodes with the measured checkout and
// may carry nothing relay decodes that the reconstructed timed input lacks.
const { fireHooks } = await import('../../fixtures/hook-harness.mjs');
const { livePayloads, sixRouteManifestSet, sixRouteSettings } = await import('../../fixtures/six-routes.mjs');
const selection = join(root, 'scripts/hook-qualification/selection.mjs');

function liveRun(dir, name, { mode = 'interactive', cases, edit = (value) => value } = {}) {
  const source = join(dir, 'settings.json'), runDir = join(dir, name);
  writeFileSync(source, JSON.stringify(sixRouteSettings()));
  const prepared = spawnSync(process.execPath, [selection, 'prepare', '--settings', source, '--output', runDir, '--side', 'baseline'], { encoding: 'utf8', env: childEnv(dir) });
  assert.equal(prepared.status, 0, prepared.stderr);
  writeFileSync(join(runDir, 'probe.json'), JSON.stringify({ side: 'baseline', sleep: 0, mode, program: 'routes' }));
  writeFileSync(join(runDir, 'claude-version.txt'), '2.1.335 (Claude Code)\n');
  const live = livePayloads(join(runDir, 'work'));
  for (const key of cases ?? Object.keys(live)) fireHooks(join(runDir, 'home/.claude/settings.json'), edit(live[key]));
  return runDir;
}

function sixSet(dir) {
  mkdirSync(join(dir, 'fixture', 'cwd'), { recursive: true });
  const file = join(dir, 'six-manifest.json');
  writeFileSync(file, JSON.stringify(sixRouteManifestSet()));
  return file;
}
const decodeLive = (dir, set, runs, routes = []) => spawnSync(process.execPath, [decoder, '--candidate', root, '--workload', workload,
  ...routes.flatMap((route) => ['--route', route]), ...runs.flatMap((run) => ['--live', run]), '--version', '2.1.335', '--mode', 'interactive', set], { encoding: 'utf8', env: childEnv(dir) });

test('decode.mjs --live covers each shown case of the plain and Notification routes', (t) => {
  // Break caught: without the live comparison, the input condition rests on decoded envelopes alone.
  const dir = scratch(t), set = sixSet(dir), run = liveRun(dir, 'interactive');
  const result = decodeLive(dir, set, [run], ['UserPromptSubmit', 'Notification:idle_prompt', 'Notification:permission_prompt', 'StopFailure', 'SessionEnd']);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.results.length, 5);
  for (const item of report.results) {
    assert.equal(item.live.length, 1);
    assert.equal(item.live[0].mode, 'interactive');
    assert.equal(item.live[0].version, '2.1.335');
    assert.ok(item.live[0].cases.every((entry) => entry.ok && entry.payloads === 1), JSON.stringify(item.live[0].cases));
  }
});

test('decode.mjs --live fails a decoded field or entry shape the timed input lacks', (t) => {
  // Break caught: a live AskUserQuestion input or an extra decoded field must not pass on the Bash benchmark.
  const dir = scratch(t), set = sixSet(dir), run = liveRun(dir, 'interactive');
  const pre = decodeLive(dir, set, [run], ['PreToolUse']);
  assert.equal(pre.status, 1);
  const cases = JSON.parse(pre.stdout).results[0].live[0].cases;
  assert.deepEqual(cases.map((entry) => [entry.case, entry.ok]), [['AskUserQuestion', false], ['other', true]]);
  assert.ok(cases[0].problems.some((problem) => /toolInput\.questions: absent from the timed input/.test(problem)), JSON.stringify(cases[0].problems));
  const grown = liveRun(dir, 'grown', { cases: ['bash'], edit: (value) => ({ ...value, tool_input: { ...value.tool_input, timeout: 120000 } }) });
  const bash = decodeLive(dir, set, [grown], ['PreToolUse']);
  assert.equal(bash.status, 1, bash.stdout);
  const other = JSON.parse(bash.stdout).results[0].live[0].cases.find((entry) => entry.case === 'other');
  assert.deepEqual(other.problems.map((problem) => problem.replace(/^[^:]+: /, '')), ['decoded.private.toolInput.timeout: absent from the timed input']);
  const invalid = liveRun(dir, 'invalid-prompt', { cases: ['prompt'], edit: (value) => ({ ...value, prompt: { text: 'not a string' } }) });
  assert.equal(decodeLive(dir, set, [invalid], ['UserPromptSubmit']).status, 0, 'an invalid live field the timed input carries is covered');
});

test('decode.mjs --live compares each matcher case with the manifest that times it', (t) => {
  // Break caught: with one payload per route, no set could ever cover both PreToolUse cases.
  const dir = scratch(t), set = sixSet(dir), run = liveRun(dir, 'interactive'), value = JSON.parse(readFileSync(set, 'utf8'));
  const base = value.manifests.find((item) => item.event === 'PreToolUse');
  const asked = { ...base, case: 'AskUserQuestion', payload: { ...base.payload, tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Q?', header: 'H', options: [{ label: 'A', description: 'a' }], multiSelect: false }] } }, padField: [] };
  const compared = (manifests) => { writeFileSync(set, JSON.stringify({ ...value, manifests })); return decodeLive(dir, set, [run]); };
  const both = compared([asked, base]);
  assert.equal(both.status, 0, both.stderr || both.stdout);
  const { results } = JSON.parse(both.stdout);
  assert.deepEqual(results.map((item) => item.case), ['AskUserQuestion', undefined]);
  for (const item of results) assert.deepEqual(item.live[0].cases.map((entry) => [entry.case, entry.timed, entry.ok]), [['AskUserQuestion', true, true], ['other', true, true]]);
  const alone = compared([asked]);
  assert.equal(alone.status, 1);
  const cases = JSON.parse(alone.stdout).results[0].live[0].cases;
  assert.deepEqual(cases.map((entry) => [entry.case, entry.timed, entry.ok]), [['AskUserQuestion', true, true], ['other', false, false]]);
  assert.match(cases[1].problems[0], /no manifest times this case/);
});

test('decode.mjs --live leaves an unshown case or mismatched version unestablished', (t) => {
  // Break caught: print mode cannot show a Notification prompt, so its rows must not pass on absence.
  const dir = scratch(t), set = sixSet(dir), run = liveRun(dir, 'print', { mode: 'print', cases: ['prompt', 'bash', 'failure', 'end'] });
  const printed = (route, version = '2.1.335', mode = 'print') => spawnSync(process.execPath, [decoder, '--candidate', root, '--workload', workload,
    '--route', route, '--live', run, '--version', version, '--mode', mode, set], { encoding: 'utf8', env: childEnv(dir) });
  const idle = printed('Notification:idle_prompt');
  assert.equal(idle.status, 1);
  assert.deepEqual(JSON.parse(idle.stdout).results[0].live[0].cases[0].problems, ['case not shown']);
  assert.equal(printed('UserPromptSubmit').status, 0, 'a print run passes a print row');
  const other = printed('UserPromptSubmit', '2.1.334');
  assert.equal(other.status, 1);
  assert.equal(JSON.parse(other.stdout).results[0].live[0].versionOk, false);
  const interactive = printed('UserPromptSubmit', '2.1.335', 'interactive');
  assert.equal(interactive.status, 1, 'a print run is no evidence for an interactive row');
  assert.equal(JSON.parse(interactive.stdout).results[0].live[0].modeOk, false);
  const unpaired = spawnSync(process.execPath, [decoder, '--candidate', root, '--workload', workload, '--live', run, set], { encoding: 'utf8', env: childEnv(dir) });
  assert.equal(unpaired.status, 2);
});

test('the coverage walk compares decoded list entries by shape, not by length or count', async () => {
  // Break caught: a live Stop with a background-task kind the benchmark never decoded must not pass.
  const { cover } = await import(pathToFileURL(decoder).href);
  const timed = { status: 'valid', value: [{ kind: 'subagent', state: 'running' }, { kind: 'shell', state: 'completed', exit: 0 }] };
  assert.deepEqual(cover({ status: 'valid', value: [{ kind: 'shell', state: 'running' }, { kind: 'subagent', state: 'x'.repeat(500) }] }, timed, 'tasks').problems, []);
  assert.deepEqual(cover({ status: 'valid', value: [{ kind: 'shell', state: 'completed', exit: 0, signal: 'TERM' }] }, timed, 'tasks').problems,
    ['tasks[0]: no timed entry has this decoded shape']);
  assert.deepEqual(cover({ status: 'valid', value: [] }, { status: 'valid', value: [] }, 'tasks').problems, []);
  assert.deepEqual(cover({ status: 'valid', value: '/abs' }, { status: 'invalid' }, 'dir').notes, ['dir: valid live, invalid in the timed input']);
});

// agy: the route templates the contract run passes as its --manifest-set, and decode --live over an agy selection run.
const templates = join(root, 'scripts/hook-qualification/agy-route-templates.json');
const { driveAgyRun, hqAgyFile } = await import('../../fixtures/agy-selection.mjs');

/** Every leaf fact of a decoded field group, with its path. @param {any} node @param {string} path @returns {[string, string][]} */
function factsOf(node, path) {
  if (node === null || typeof node !== 'object') return [];
  if (['valid', 'missing', 'invalid'].includes(node.status)) {
    const inner = node.status === 'valid' && node.value !== null && typeof node.value === 'object' ? factsOf(node.value, path) : [];
    return [[path, node.status], ...inner];
  }
  return Object.entries(node).flatMap(([key, value]) => factsOf(value, `${path}.${key}`));
}

test('the agy route templates time SessionStart and Stop at the workload size, with every decoded field valid and no digest', async (t) => {
  // Break caught: a template the decoder rejects (a relative transcriptPath), a missing binding, or a digest the step-3 freezer owns.
  const dir = scratch(t);
  const set = JSON.parse(readFileSync(templates, 'utf8'));
  const { AGY_BINDINGS } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/hook-settings.mjs')).href);
  assert.deepEqual(set.manifests.map((manifest) => manifest.event), AGY_BINDINGS.map((binding) => binding.event));
  for (const manifest of set.manifests) {
    assert.deepEqual(Object.keys(manifest).sort(), ['event', 'fixture', 'harness', 'mode', 'note', 'padField', 'payload', 'schema'], manifest.event);
    assert.deepEqual([manifest.harness, manifest.mode], ['agy', 'interactive']);
  }
  assert.equal(/digest|sha256/i.test(JSON.stringify(set.manifests.map(({ note, ...rest }) => rest))), false);
  const run = spawnSync(process.execPath, [decoder, '--candidate', root, '--workload', workload, templates], { encoding: 'utf8', env: childEnv(dir) });
  assert.equal(run.status, 0, run.stderr);
  const payloadBytes = JSON.parse(readFileSync(workload, 'utf8')).qualification.payloadBytes;
  for (const result of JSON.parse(run.stdout).results) {
    assert.equal(result.bytes, payloadBytes, result.event);
    assert.ok(result.paddedBytes > 0, result.event);
    const decoded = factsOf({ identity: result.decoded.identity, facts: result.decoded.facts, private: result.decoded.private }, result.event);
    assert.ok(decoded.length > 0);
    assert.deepEqual(decoded.filter(([, status]) => status !== 'valid'), [], `${result.event}: every decoded field is valid`);
  }
  const { validateManifest } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/baseline.mjs')).href);
  for (const manifest of set.manifests) assert.throws(() => validateManifest(manifest, { harness: manifest.harness, event: manifest.event }), manifest.event);
});

/** A prepared and driven agy selection run. @param {string} dir */
async function agyLiveRun(dir) {
  const { prepareSelection } = await import(pathToFileURL(selection).href);
  const { planHooks } = await import(pathToFileURL(join(root, 'src/install/hooks.js')).href);
  const source = join(dir, 'agy-hooks.json'), runDir = join(dir, 'agy-run');
  writeFileSync(source, JSON.stringify(hqAgyFile()));
  prepareSelection({ settings: source, output: runDir, side: 'candidate', harness: 'agy', planHooks, relayBin: join(root, 'bin/relay.js') });
  return driveAgyRun(runDir);
}

test('decode.mjs --live compares an agy selection run with the agy route templates', async (t) => {
  // Break caught: decode judged on another session than selection, or an agy run whose version cannot be read.
  const dir = scratch(t), run = await agyLiveRun(dir);
  const live = (version = '1.6.1') => spawnSync(process.execPath, [decoder, '--candidate', root, '--workload', workload, '--live', run,
    '--version', version, '--mode', 'interactive', templates], { encoding: 'utf8', env: childEnv(dir) });
  const result = live();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.results.map((item) => item.event), ['SessionStart', 'Stop']);
  for (const item of report.results) {
    assert.equal(item.live.length, 1);
    const [compared] = item.live;
    assert.deepEqual([compared.version, compared.mode, compared.versionOk, compared.modeOk, compared.ok], ['1.6.1', 'interactive', true, true, true]);
    assert.deepEqual(compared.cases.map((entry) => [entry.case, entry.timed, entry.payloads, entry.problems]), [['all', true, 2, []]], item.event);
  }
  const other = live('1.6.2');
  assert.equal(other.status, 1);
  assert.equal(JSON.parse(other.stdout).results[0].live[0].versionOk, false);
});

test('decode.mjs --live fails an agy payload carrying a decoded field the template lacks', async (t) => {
  // Break caught: a live Stop whose decoded facts the timed template does not carry passing decode.
  const dir = scratch(t), run = await agyLiveRun(dir);
  const set = JSON.parse(readFileSync(templates, 'utf8'));
  const stop = set.manifests.find((manifest) => manifest.event === 'Stop');
  delete stop.payload.fullyIdle;
  const reduced = join(dir, 'reduced.json');
  writeFileSync(reduced, JSON.stringify(set));
  const result = spawnSync(process.execPath, [decoder, '--candidate', root, '--workload', workload, '--route', 'Stop', '--live', run,
    '--version', '1.6.1', '--mode', 'interactive', reduced], { encoding: 'utf8', env: childEnv(dir) });
  assert.equal(result.status, 1, result.stderr || result.stdout);
  const [compared] = JSON.parse(result.stdout).results[0].live;
  assert.ok(compared.cases[0].problems.some((problem) => /decoded\.facts\.fullyIdle: decoded valid live, missing from the timed input/.test(problem)), JSON.stringify(compared.cases));
});

test('every Claude Code payload decodes to its event and case', async () => {
  // Break caught: a composition manifest built from a payload that relay decodes as another event, or that selects another matcher case, times the wrong route.
  const { buildTimedInput } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/run.mjs')).href);
  const { coverage, decodedOf } = await import(pathToFileURL(decoder).href);
  const { caseOf, routeCases, routeOf } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/hook-settings.mjs')).href);
  const { normalizeHookEvent } = await import(pathToFileURL(join(root, 'src/adapters/hook-event.js')).href);
  const { bindingsFor } = await import(pathToFileURL(join(root, 'src/install/hooks.js')).href);
  const { payloadBytes } = JSON.parse(readFileSync(workload, 'utf8')).qualification;
  const { schema, manifests } = JSON.parse(readFileSync(join(root, 'scripts/hook-qualification/claude-code-payloads.json'), 'utf8'));
  assert.equal(schema, 1);
  // The matchers hq's table gives each event, which name its cases.
  const matchers = { SessionStart: ['startup|resume|clear'], PreToolUse: ['*', 'AskUserQuestion'] };
  const expected = [
    ['SessionStart', 'startup', 'session-start'], ['SessionStart', 'clear', 'session-start'], ['UserPromptSubmit', 'all', 'prompt'],
    ['PreToolUse', 'other', 'before-tool'], ['PreToolUse', 'AskUserQuestion', 'before-tool'],
    ['Notification:idle_prompt', 'idle_prompt', 'needs-input'], ['Notification:permission_prompt', 'permission_prompt', 'needs-approval'],
    ['Stop', 'all', 'turn-end'], ['StopFailure', 'all', 'turn-error'], ['SessionEnd', 'all', 'session-end'],
  ];
  const seen = manifests.map((manifest) => {
    assert.deepEqual([manifest.schema, manifest.harness, manifest.mode, manifest.fixture], [1, 'claude-code', 'interactive', 'fixture']);
    const built = buildTimedInput(manifest, { fixture: '/fixture', payloadBytes }), route = routeOf(manifest.event);
    assert.equal(Buffer.byteLength(built.input), payloadBytes, `${manifest.event} is timed at the workload's payloadBytes`);
    const event = normalizeHookEvent('claude-code', manifest.event, built.input, { invokingCwd: built.cwd });
    assert.equal(event.identity.status, 'valid', manifest.event);
    const name = caseOf(route, routeCases(route, (matchers[manifest.event] ?? [undefined]).map((matcher) => ({ matcher }))), manifest.payload)?.name;
    // A payload that stands for one literal case alone names it, as the runner's manifests do.
    assert.equal(manifest.case, ['clear', 'AskUserQuestion'].includes(name) ? name : undefined, manifest.event);
    // What the harness sends, as the decoder fixtures record it, has no decoded field or shape the timed input lacks.
    const fixture = JSON.parse(readFileSync(join(root, `tests/fixtures/hook-events/claude-code.${manifest.event.replace(':', '.')}.input.json`), 'utf8'));
    if (manifest.case === undefined) {
      assert.deepEqual(coverage(decodedOf(normalizeHookEvent('claude-code', manifest.event, JSON.stringify(fixture), { invokingCwd: '/repo' })), decodedOf(event)).problems, [], manifest.event);
    }
    return [manifest.event, name, event.kind];
  });
  assert.deepEqual(seen, expected);
  assert.deepEqual([...new Set(manifests.map((manifest) => manifest.event))].sort(), bindingsFor('claude-code').map((binding) => binding.event).sort());
  assert.doesNotMatch(JSON.stringify(manifests), /\/home\/(?!u\/)/, 'synthetic values only');
});
