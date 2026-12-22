// @ts-check
// Claude Code, Codex and agy native hook selection probe and offline verdicts for latency-support evidence.
//   node selection.mjs prepare --settings FILE --output NEW_RUN_DIR --side baseline|candidate [--harness claude-code|codex|agy] [--relay CHECKOUT] [--sleep SEC]
//   node selection.mjs run --settings FILE --output NEW_RUN_DIR --side baseline|candidate --mode interactive|print [--harness claude-code|codex|agy] [--program routes] [--sleep SEC] [--claude PATH] [--codex PATH] [--harness-bin PATH] [--relay CHECKOUT]
//   node selection.mjs verdict [--sleep SEC] RUN_DIR...
//   node selection.mjs verdict --route ROUTE --version V --mode interactive|print [--harness claude-code|codex] [--sleep SEC] RUN_DIR...
//   node selection.mjs verdict --harness agy RUN_DIR...
//   node selection.mjs map MANIFEST_SET BASELINE_RUN CANDIDATE_RUN ROUTE
// The recorder subcommand is invoked by the harness, not by operators. Without --route, verdict judges the
// SessionStart startup/resume and Stop runs of the default program; with it, one relay route per matcher case.
//
// selection-agy.mjs prepares, drives and judges agy's runs, and says what its --settings file is.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { candidateAddition } from './baseline.mjs';
import { bindingCases, caseOf, commandWords, entrySelects, isRouteBinding, matcherLiterals, matcherSelects, routeOf } from './hook-settings.mjs';
import { runClaudeTurns, runCodexTurns, versionIn } from './live.mjs';
import { PAYLOAD_NAME, logs, quote, readJson, requireThat, sha, writeJson } from './recorder-log.mjs';
import { agyConversations, judgeAgySelection, prepareAgySelection, recordedBinary, runAgySelection } from './selection-agy.mjs';

const SELECTION_HARNESSES = ['claude-code', 'codex', 'agy'];
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

/**
 * The dotted harness version recorded in a selection run directory: `claude-version.txt` for Claude Code,
 * `codex-version.txt` (`codex-cli X.Y.Z`) for Codex, and the binary identity's version (recordedBinary) for agy.
 * @param {string} runDir @param {string} [harness]
 */
export function recordedVersion(runDir, harness = 'claude-code') {
  requireThat(SELECTION_HARNESSES.includes(harness), `unsupported selection harness ${harness}`);
  if (harness === 'agy') return recordedBinary(runDir).version;
  const file = harness === 'codex' ? 'codex-version.txt' : 'claude-version.txt';
  const version = versionIn(readFileSync(join(runDir, file), 'utf8'));
  requireThat(version, `${runDir}: ${file} holds no version`);
  return version;
}

/**
 * Prepare a selection run directory from a settings file. agy takes hq's rendered hooks file and needs the
 * candidate's planHooks and relay entry for its planned relay lines (prepareAgySelection).
 * @param {{settings: string, output: string, side: string, sleep?: number, harness?: string, planHooks?: Function, relayBin?: string}} options
 */
export function prepareSelection({ settings, output, side, sleep = 0, harness = 'claude-code', planHooks, relayBin }) {
  requireThat(SELECTION_HARNESSES.includes(harness), '--harness must be claude-code, codex or agy');
  if (harness === 'agy') return prepareAgySelection({ settings, output, side, sleep, planHooks, relayBin });
  requireThat(['baseline', 'candidate'].includes(side), '--side must be baseline or candidate');
  requireThat(Number.isFinite(sleep) && sleep >= 0, '--sleep must be a nonnegative number');
  const sourceBytes = readFileSync(settings);
  const source = JSON.parse(sourceBytes.toString('utf8'));
  requireThat(source.hooks && typeof source.hooks === 'object' && !Array.isArray(source.hooks), 'settings need a hooks table');
  const runDir = resolve(output);
  mkdirSync(runDir, { mode: 0o700 });
  const configDir = harness === 'codex' ? 'home/.codex' : 'home/.claude';
  const configFile = harness === 'codex' ? 'home/.codex/hooks.json' : 'home/.claude/settings.json';
  for (const dir of [configDir, 'work', 'requests', 'payloads']) mkdirSync(join(runDir, dir), { recursive: true, mode: 0o700 });
  const hooks = structuredClone(source.hooks), expected = {}, script = fileURLToPath(import.meta.url);
  for (const [event, groups] of Object.entries(hooks)) {
    requireThat(Array.isArray(groups), `${event}: hook groups must be an array`);
    let index = 0;
    for (const group of groups) {
      requireThat(Array.isArray(group.hooks), `${event}: a hook group needs hooks`);
      for (const hook of group.hooks) {
        requireThat(hook.type === 'command' && typeof hook.command === 'string'
          && Object.keys(hook).every((key) => ['type', 'command', 'timeout'].includes(key)), `${event} ${index}: unsupported hook options`);
        const matcher = group.matcher;
        (expected[event] ??= []).push({ index, matcher, timeout: hook.timeout, command: hook.command });
        hook.command = [process.execPath, script, 'record', runDir, side, event, index, sleep].map(quote).join(' ');
        index++;
      }
    }
  }
  writeJson(join(runDir, configFile), { hooks });
  writeJson(join(runDir, 'expected-entries.json'), expected);
  writeJson(join(runDir, 'probe.json'), { ...(harness === 'claude-code' ? {} : { harness }), side, sleep });
  writeFileSync(join(runDir, 'source.sha256'), `${sha(sourceBytes)}  ${settings}\n`, { mode: 0o600 });
  return { runDir, events: Object.fromEntries(Object.entries(expected).map(([event, entries]) => [event, entries.length])) };
}

function recordSelection(argv) {
  const [runDir, side, event, indexText, sleepText = '0'] = argv;
  const index = Number(indexText), sleep = Number(sleepText);
  requireThat(runDir && side && event && Number.isSafeInteger(index) && Number.isFinite(sleep) && sleep >= 0, 'invalid recorder arguments');
  const stamp = () => (Date.now() / 1000).toFixed(3);
  const line = (what) => `${side} ${event} ${index} ${process.pid} ${what} ${stamp()}\n`;
  appendFileSync(join(runDir, 'selection.log'), line('start'), { mode: 0o600 });
  writeFileSync(join(runDir, 'payloads', `${event}-${index}-${Date.now()}-${process.pid}.json`), readFileSync(0), { mode: 0o600 });
  if (sleep > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.round(sleep * 1000));
  appendFileSync(join(runDir, 'selection.log'), line('end'), { mode: 0o600 });
}

function durationParts(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(String(value));
  return match ? { integer: match[1], fraction: match[2] ?? '', exponent: Number(match[3] ?? 0) } : null;
}

function timeoutNanoseconds(value) {
  const parts = durationParts(value);
  if (!parts) return null;
  const scale = 9 - parts.fraction.length + parts.exponent, digits = BigInt(`${parts.integer}${parts.fraction}`);
  return scale >= 0 ? digits * 10n ** BigInt(scale) : digits / 10n ** BigInt(-scale);
}

function timeoutMilliseconds(value) {
  const parts = durationParts(value);
  if (!parts) return null;
  const digits = `${parts.integer}${parts.fraction}`, point = parts.integer.length + parts.exponent + 3;
  const text = point <= 0 ? `0.${'0'.repeat(-point)}${digits}`
    : point >= digits.length ? `${digits}${'0'.repeat(point - digits.length)}`
      : `${digits.slice(0, point)}.${digits.slice(point)}`;
  const [whole, fraction] = text.split('.');
  const normalizedWhole = whole.replace(/^0+(?=\d)/, '') || '0', normalizedFraction = (fraction ?? '').replace(/0+$/, '');
  return normalizedFraction ? `${normalizedWhole}.${normalizedFraction}` : normalizedWhole;
}

/**
 * Whether Claude Code's SessionStart entries include `clear` on the route's relay binding (or, when no relay
 * binding is present in a native-only test fixture, on any SessionStart entry's literal matcher).
 * @param {{matcher?: unknown, command: string}[]} entries
 */
function sessionStartSelectsClear(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  const route = routeOf('SessionStart', 'claude-code');
  if (entries.some((entry) => isRouteBinding(entry, 'SessionStart', 'claude-code'))) {
    return bindingCases(route, entries, 'claude-code').some((item) => item.name === 'clear');
  }
  return entries.some((entry) => matcherLiterals(entry.matcher)?.includes('clear') ?? false);
}

/** @param {any} value @returns {string|null} */
const sessionIdIn = (value) => typeof value?.session_id === 'string' && value.session_id.length > 0 ? value.session_id : null;

export function judgeSelection(runDirs, { sleep = 0 } = {}) {
  const reports = [];
  let ok = true;
  for (const runDir of runDirs) {
    const expected = readJson(join(runDir, 'expected-entries.json'));
    const probe = existsSync(join(runDir, 'probe.json')) ? readJson(join(runDir, 'probe.json')) : {};
    const expectClear = probe.mode !== 'print' && sessionStartSelectsClear(expected.SessionStart ?? []);
    const expectedSources = expectClear ? ['startup', 'resume', 'clear'] : ['startup', 'resume'];
    const records = logs(runDir);
    const side = records[0]?.side;
    requireThat(side, `${runDir}: the selection log has no recorder side`);
    const debug = sleep > 0 ? ['debug-1.log', 'debug-2.log'].map((file) => { try { return readFileSync(join(runDir, file), 'utf8'); } catch { return ''; } }) : [];
    const payloadDir = join(runDir, 'payloads');
    const malformedPayloads = [], payloadFormats = new Set();
    const payloadRecords = readdirSync(payloadDir).flatMap((file) => {
      const match = /^([A-Za-z][A-Za-z0-9:_]*)-(\d+)-(\d+)(?:-(\d+))?\.json$/.exec(file);
      const stamp = match ? BigInt(match[3]) : -1n;
      const archive = match && match[4] === undefined && stamp >= 1000000000000000n;
      const current = match && match[4] !== undefined && stamp >= 100000000000n && stamp < 1000000000000000n;
      if (!match || (!archive && !current)) {
        malformedPayloads.push(file);
        return [];
      }
      payloadFormats.add(archive ? 'archive' : 'current');
      if (!['SessionStart', 'Stop'].includes(match[1])) return [];
      const path = join(payloadDir, file);
      return [{ event: match[1], index: Number(match[2]), pid: match[4] ? Number(match[4]) : null,
        timeNs: archive ? stamp : stamp * 1000000n, path, value: readJson(path), start: null }];
    });
    for (const payload of payloadRecords) {
      const entry = (expected[payload.event] ?? []).find((item) => item.index === payload.index);
      const timesOut = sleep > 0 && entry && entry.timeout !== undefined && entry.timeout !== null && entry.timeout < sleep;
      const timeoutNs = timesOut ? timeoutNanoseconds(entry.timeout) : null;
      let candidates = records.filter((r) => r.event === payload.event && r.index === payload.index && r.what === 'start');
      if (payload.pid !== null) candidates = candidates.filter((r) => r.pid === payload.pid);
      candidates = candidates.filter((start) => {
        if (payload.timeNs < start.timeNs) return false;
        const end = records.find((r) => r.event === payload.event && r.index === payload.index && r.pid === start.pid && r.what === 'end');
        if (end) return payload.timeNs <= end.timeNs;
        return timesOut ? timeoutNs !== null && payload.timeNs <= start.timeNs + timeoutNs : true;
      });
      if (candidates.length === 1) payload.start = candidates[0];
    }
    const resumeOrder = Math.min(...payloadRecords.filter((r) => r.event === 'SessionStart' && r.value.source === 'resume' && r.start).map((r) => r.start.ordinal));
    const clearOrder = expectClear ? Math.min(...payloadRecords.filter((r) => r.event === 'SessionStart' && r.value.source === 'clear' && r.start).map((r) => r.start.ordinal)) : Infinity;
    const checks = [
      ...malformedPayloads.map((file) => `malformed payload filename ${file} FAIL`),
      ...(payloadFormats.size > 1 ? [`mixed payload formats ${JSON.stringify([...payloadFormats])} FAIL`] : []),
      ...records.filter((record) => !record.valid).map((record) => `invalid recorder record at ordinal ${record.ordinal} FAIL`),
    ];
    ok &&= malformedPayloads.length === 0 && payloadFormats.size === 1 && records.every((record) => record.valid);
    /** @type {string|null} */
    let startupId = null, clearId = null;
    if (expectClear) {
      const ofSource = (/** @type {string} */ source) => payloadRecords.filter((r) => r.event === 'SessionStart' && r.value.source === source);
      const startRecs = ofSource('startup'), resumeRecs = ofSource('resume'), clearRecs = ofSource('clear');
      const startIds = new Set(startRecs.map((r) => sessionIdIn(r.value)));
      const resumeIds = new Set(resumeRecs.map((r) => sessionIdIn(r.value)));
      const clearIds = new Set(clearRecs.map((r) => sessionIdIn(r.value)));
      const attributed = startRecs.length > 0 && resumeRecs.length > 0 && clearRecs.length > 0
        && startIds.size === 1 && !startIds.has(null)
        && resumeIds.size === 1 && [...resumeIds][0] === [...startIds][0]
        && clearIds.size === 1 && !clearIds.has(null) && [...clearIds][0] !== [...startIds][0]
        && clearOrder > resumeOrder;
      if (attributed) { startupId = [...startIds][0]; clearId = [...clearIds][0]; }
      else { ok = false; checks.push('SessionStart clear session attribution FAIL'); }
    }
    for (const event of ['SessionStart', 'Stop']) {
      const entries = expected[event];
      requireThat(Array.isArray(entries), `${runDir}: expected entries lack ${event}`);
      const expectedIndices = new Set(entries.map((entry) => entry.index));
      const fired = new Set(records.filter((r) => r.event === event && r.what === 'start').map((r) => r.index));
      const ended = new Set(records.filter((r) => r.event === event && r.what === 'end').map((r) => r.index));
      const payloadIndices = new Set(payloadRecords.filter((r) => r.event === event).map((r) => r.index));
      let good = true;
      const counts = {};
      for (const index of new Set([...expectedIndices, ...fired, ...ended, ...payloadIndices])) {
        const entry = entries.find((item) => item.index === index);
        const startRecords = records.filter((r) => r.event === event && r.index === index && r.what === 'start');
        const endRecords = records.filter((r) => r.event === event && r.index === index && r.what === 'end');
        const invocations = payloadRecords.filter((r) => r.event === event && r.index === index);
        const timesOut = sleep > 0 && entry && entry.timeout !== undefined && entry.timeout !== null && entry.timeout < sleep;
        const wantSources = event === 'SessionStart' && entry ? expectedSources.filter((src) => matcherSelects(entry.matcher, src)) : [];
        const expectedCount = event === 'SessionStart' ? wantSources.length : (expectClear ? 3 : 2);
        const expectedEnds = timesOut ? 0 : expectedCount;
        let payloadGood = invocations.length === expectedCount && invocations.every((r) => r.start)
          && startRecords.every((start) => invocations.some((r) => r.start === start));
        for (const invocation of invocations) {
          if (!invocation.start) { payloadGood = false; continue; }
          const correspondingEnds = records.filter((r) => r.event === event && r.index === index && r.what === 'end' && r.pid === invocation.start.pid).length;
          if (correspondingEnds !== (timesOut ? 0 : 1)) payloadGood = false;
        }
        if (event === 'SessionStart') {
          payloadGood &&= wantSources.every((src) => invocations.filter((r) => r.value.source === src).length === 1);
        } else if (expectClear) {
          payloadGood &&= invocations.filter((r) => r.start?.ordinal < resumeOrder && sessionIdIn(r.value) === startupId).length === 1
            && invocations.filter((r) => r.start?.ordinal > resumeOrder && r.start?.ordinal < clearOrder && sessionIdIn(r.value) === startupId).length === 1
            && invocations.filter((r) => r.start?.ordinal > clearOrder && sessionIdIn(r.value) === clearId).length === 1;
        } else {
          payloadGood &&= invocations.filter((r) => r.start?.ordinal < resumeOrder).length === 1
            && invocations.filter((r) => r.start?.ordinal > resumeOrder).length === 1;
        }
        let entryGood = expectedIndices.has(index) && startRecords.length === expectedCount && endRecords.length === expectedEnds && payloadGood;
        if (timesOut && expectedCount > 0) {
          // The harness logs the recorder's shell-quoted command words, exactly as prepareSelection writes them.
          const evidence = `${[side, event, index, sleep].map(quote).join(' ')}] timed out after ${timeoutMilliseconds(entry.timeout)}ms`;
          const need1 = event === 'SessionStart' ? (wantSources.includes('startup') ? 1 : 0) : 1;
          const need2 = event === 'SessionStart' ? (wantSources.includes('resume') ? 1 : 0) + (wantSources.includes('clear') ? 1 : 0) : (expectClear ? 2 : 1);
          const eachTurn = (debug[0].split(evidence).length - 1) >= need1 && (debug[1].split(evidence).length - 1) >= need2;
          entryGood &&= eachTurn;
          if (eachTurn) checks.push(`${event} ${index} timed out after ${timeoutMilliseconds(entry.timeout)}ms`);
        }
        good &&= entryGood;
        counts[index] = `${startRecords.length} start/${endRecords.length} end/${invocations.length} payloads`;
      }
      good &&= [...fired].every((index) => expectedIndices.has(index));
      good &&= [...ended].every((index) => expectedIndices.has(index));
      good &&= [...payloadIndices].every((index) => expectedIndices.has(index));
      ok &&= good;
      checks.push(`${event} expected ${JSON.stringify([...expectedIndices])} ${JSON.stringify(counts)} ${good ? 'PASS' : 'FAIL'}`);
    }
    const payloads = payloadRecords.filter((r) => r.event === 'SessionStart').sort((a, b) => a.timeNs < b.timeNs ? -1 : a.timeNs > b.timeNs ? 1 : 0).map((r) => ({
      source: r.value.source ?? null, bytes: readFileSync(r.path).byteLength,
      extra: Object.keys(r.value).filter((key) => !['cwd', 'hook_event_name', 'session_id', 'source', 'transcript_path'].includes(key)).sort() }));
    reports.push({ runDir, checks, payloads });
  }
  return { ok, reports };
}

// The relay `hook` command for the route is the binding the manifest times. A relay hook for another route
// key, or any other relay subcommand (the native ask hook), is a distinct entry and never stands in for it.
function entryName(expectedEntry, routeKey) {
  const words = commandWords(expectedEntry.command);
  const relay = words.findIndex((word) => basename(word) === 'relay.js');
  if (basename(words[0]) !== 'node' || relay < 0) return basename(words[0]);
  if (isRouteBinding(expectedEntry, routeKey)) return 'relay';
  return words[relay + 1] === 'hook' ? `relay-hook:${words.at(-1)}` : `relay-${words[relay + 1] ?? 'bare'}`;
}
const same = (left, right) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

export function mapSelection({ manifest, baselineRun, candidateRun, event }) {
  const [harness, candidateHarness] = [baselineRun, candidateRun].map((run) => readJson(join(run, 'probe.json')).harness ?? 'claude-code');
  requireThat(harness === candidateHarness, `the runs are of different harnesses (${harness}, ${candidateHarness})`);
  const set = readJson(manifest), routes = (set.manifests ?? [set]).filter((item) => item.event === event && (item.harness ?? 'claude-code') === harness);
  requireThat(routes.length > 0, `${manifest}: no ${harness} ${event} manifest`);
  const native = routeOf(event, harness);
  // A declared addition runs inside the candidate relay's own entry, so it adds no settings entry.
  const [candidateOnly, ...others] = new Set(routes.map((route) => candidateAddition(route)));
  requireThat(others.length === 0, `${manifest}: the ${event} manifests declare different candidate-only invocations`);
  const entries = (run) => (readJson(join(run, 'expected-entries.json'))[native.event] ?? []).map((item) => ({
    name: entryName(item, event), timeout: item.timeout ?? null, matcher: item.matcher ?? null, command: item.command }));
  const baselineAll = entries(baselineRun), candidateAll = entries(candidateRun);
  const accountOf = (route) => {
    const mapping = {};
    for (const branch of route.branches) {
      const name = branch.role === 'deployed-relay' ? 'relay' : branch.settingsEntry ?? branch.name.split('.')[0];
      (mapping[name] ??= []).push(branch.name);
    }
    const retained = route.branches.filter((branch) => branch.role === 'native' && branch.migrates === false).map((branch) => branch.settingsEntry ?? branch.name.split('.')[0]);
    const addedNative = (route.candidateBranches ?? []).map((branch) => branch.settingsEntry ?? branch.name.split('.')[0]);
    const branchNames = new Set(route.branches.map((branch) => branch.name));
    const missingReplacements = (route.replacementMap ?? []).map((item) => item.baseline)
      .filter((name) => typeof name === 'string' && !name.includes(':') && !branchNames.has(name));
    return { mapping, retained, addedNative, missingReplacements };
  };
  const unique = (list) => new Set(list.map((entry) => entry.command)).size === list.length;
  // Every matcher case the binding has: each must select exactly the entries accounted for by the branches of the
  // manifest that times it, the one naming the case or else the one naming none.
  const allCases = bindingCases(native, [...baselineAll, ...candidateAll], harness);
  const boundCaseNames = new Set(allCases.map((item) => item.name));
  // A retained native hook keeps its exact command and timeout. Its matcher must match verbatim unless it widened
  // strictly into additional literal cases covered by this route's binding (each verified on its own case).
  const retainedMatcherOk = (beforeMatcher, afterMatcher) => {
    if (isDeepStrictEqual(beforeMatcher, afterMatcher)) return true;
    const beforeLits = matcherLiterals(beforeMatcher), afterLits = matcherLiterals(afterMatcher);
    if (beforeLits === null || afterLits === null) return false;
    const beforeSet = new Set(beforeLits), afterSet = new Set(afterLits);
    return beforeLits.every((lit) => afterSet.has(lit)) && afterLits.every((lit) => beforeSet.has(lit) || boundCaseNames.has(lit));
  };
  const cases = allCases.map((item) => {
    const route = routes.find((entry) => entry.case === item.name) ?? routes.find((entry) => entry.case === undefined);
    requireThat(route, `${manifest}: no ${event} manifest times case ${item.name}`);
    const { mapping, retained, addedNative, missingReplacements } = accountOf(route);
    const baseline = baselineAll.filter((entry) => entrySelects(entry, item)), candidate = candidateAll.filter((entry) => entrySelects(entry, item));
    const baselineGood = same(baseline.map((entry) => entry.name), Object.keys(mapping)) && missingReplacements.length === 0 && unique(baseline);
    const retainedGood = retained.every((name) => {
      const before = baseline.filter((entry) => entry.name === name), after = candidate.filter((entry) => entry.name === name);
      return before.length === 1 && after.length === 1
        && isDeepStrictEqual(before[0].command, after[0].command)
        && isDeepStrictEqual(before[0].timeout, after[0].timeout)
        && retainedMatcherOk(before[0].matcher, after[0].matcher);
    });
    const addedGood = addedNative.every((name) => !retained.includes(name)
      && baseline.every((entry) => entry.name !== name)
      && candidate.filter((entry) => entry.name === name).length === 1);
    const expectedCandidate = ['relay', ...retained, ...addedNative];
    const candidateGood = same(candidate.map((entry) => entry.name), expectedCandidate) && retainedGood && addedGood && unique(candidate);
    return { case: item.name, ok: baselineGood && candidateGood,
      baseline: { entries: baseline, mapping, ok: baselineGood },
      candidate: { entries: candidate, expected: expectedCandidate, ok: candidateGood } };
  });
  requireThat(cases.length > 0, `${event}: the binding has no matcher case`);
  return { ok: cases.every((item) => item.ok), candidateOnly, cases };
}

/**
 * Judge one relay route's native selection per matcher case, at one harness version and session mode.
 * Every invocation of the route's native event is checked against the entries its matcher value selects,
 * so an entry fired for another matcher's invocation fails; every case of the route must be shown, except
 * a case the caller names as one the mode cannot show (`notApplicable`), which is reported as such when
 * unshown. Each report lists the cases it showed.
 * @param {string[]} runDirs @param {{route: string, version: string, mode: string, sleep?: number, notApplicable?: string[], harness?: string}} options
 */
export function judgeRoute(runDirs, { route: routeKey, version, mode, sleep = 0, notApplicable = [], harness }) {
  requireThat(harness !== 'agy', 'agy selection is judged per conversation: use judgeAgySelection');
  requireThat(harness === undefined || SELECTION_HARNESSES.includes(harness), '--harness must be claude-code or codex');
  requireThat(typeof version === 'string' && version.length > 0, 'a route verdict needs --version');
  requireThat(['interactive', 'print'].includes(mode), 'a route verdict needs --mode interactive or print');
  const reports = [];
  let ok = true;
  for (const runDir of runDirs) {
    const checks = [], fail = (/** @type {string} */ text) => { checks.push(`${text} FAIL`); ok = false; };
    const probe = readJson(join(runDir, 'probe.json'));
    const runHarness = probe.harness ?? 'claude-code';
    requireThat(runHarness !== 'agy', `${runDir}: agy selection is judged per conversation: use judgeAgySelection`);
    requireThat(SELECTION_HARNESSES.includes(runHarness), `${runDir}: unsupported probe harness ${runHarness}`);
    if (harness !== undefined && runHarness !== harness) fail(`harness ${runHarness} (expected ${harness})`);
    const route = routeOf(routeKey, runHarness);
    const recorded = recordedVersion(runDir, runHarness);
    if (recorded !== version) fail(`harness version ${recorded} (expected ${version})`);
    if (probe.mode !== mode) fail(`session mode ${probe.mode ?? 'unrecorded'} (expected ${mode})`);
    const entries = readJson(join(runDir, 'expected-entries.json'))[route.event];
    requireThat(Array.isArray(entries) && entries.length > 0, `${runDir}: expected entries lack ${route.event}`);
    const cases = bindingCases(route, entries, runHarness);
    const records = logs(runDir);
    for (const record of records) if (!record.valid) fail(`invalid recorder record at ordinal ${record.ordinal}`);
    const starts = records.filter((r) => r.valid && r.event === route.event && r.what === 'start');
    const ends = records.filter((r) => r.valid && r.event === route.event && r.what === 'end');
    const payloads = [];
    for (const file of readdirSync(join(runDir, 'payloads'))) {
      const match = PAYLOAD_NAME.exec(file);
      if (!match || match[4] === undefined) { fail(`payload filename ${file} is not in the recorder's current format`); continue; }
      if (match[1] !== route.event) continue;
      const path = join(runDir, 'payloads', file);
      payloads.push({ index: Number(match[2]), pid: Number(match[4]), value: readJson(path), bytes: readFileSync(path).byteLength });
    }
    const indices = new Set(entries.map((entry) => entry.index));
    for (const item of [...starts, ...ends, ...payloads]) if (!indices.has(item.index)) fail(`${route.event} index ${item.index} is not an expected entry`);
    // Pair each recorder start with the raw payload its own process wrote.
    const invocations = [];
    for (const start of starts) {
      const own = payloads.filter((p) => p.index === start.index && p.pid === start.pid);
      if (own.length !== 1) { fail(`${route.event} ${start.index} pid ${start.pid} has ${own.length} payloads`); continue; }
      invocations.push({ start, payload: own[0] });
    }
    for (const payload of payloads) {
      if (!starts.some((start) => start.index === payload.index && start.pid === payload.pid)) fail(`${route.event} ${payload.index} pid ${payload.pid} payload has no recorder start`);
    }
    const timesOut = (/** @type {any} */ entry) => sleep > 0 && entry.timeout !== undefined && entry.timeout !== null && entry.timeout < sleep;
    const debug = readdirSync(runDir).filter((file) => /^debug-\d+\.log$/.test(file)).map((file) => readFileSync(join(runDir, file), 'utf8')).join('\n');
    for (const { start } of invocations) {
      const entry = entries.find((item) => item.index === start.index);
      if (!entry) continue;
      const own = ends.filter((end) => end.index === start.index && end.pid === start.pid).length;
      if (own !== (timesOut(entry) ? 0 : 1)) fail(`${route.event} ${start.index} pid ${start.pid} has ${own} end records`);
    }
    for (const entry of entries.filter(timesOut)) {
      const fired = starts.filter((start) => start.index === entry.index).length;
      const evidence = `${[probe.side, route.event, entry.index, sleep].map(quote).join(' ')}] timed out after ${timeoutMilliseconds(entry.timeout)}ms`;
      const logged = debug.split(evidence).length - 1;
      if (fired > 0 && logged < fired) fail(`${route.event} ${entry.index} timed out ${logged} of ${fired} times in the debug logs`);
      else if (fired > 0) checks.push(`${route.event} ${entry.index} timed out after ${timeoutMilliseconds(entry.timeout)}ms`);
    }
    // Group invocations by the matcher value they carried; each group fires exactly its selected entries.
    const groups = new Map();
    for (const invocation of invocations) {
      const value = route.field === null ? '*' : invocation.payload.value?.[route.field];
      const key = typeof value === 'string' ? value : `<${typeof value}>`;
      (groups.get(key) ?? groups.set(key, []).get(key)).push(invocation);
    }
    const claudeStart = runHarness === 'claude-code' && route.event === 'SessionStart';
    const sessionIdsFor = (/** @type {string} */ key) => new Set((groups.get(key) ?? []).map((/** @type {any} */ inv) => sessionIdIn(inv.payload.value)).filter((/** @type {string|null} */ id) => id !== null));
    const priorStartGroup = claudeStart ? [...(groups.get('startup') ?? []), ...(groups.get('resume') ?? [])] : [];
    const priorMissingId = priorStartGroup.some((/** @type {any} */ inv) => sessionIdIn(inv.payload.value) === null);
    const priorStartIds = claudeStart ? new Set([...sessionIdsFor('startup'), ...sessionIdsFor('resume')]) : new Set();
    const knownStartIds = claudeStart ? new Set([...priorStartIds, ...sessionIdsFor('clear')]) : new Set();
    const shown = new Map(cases.map((item) => [item.name, 0]));
    for (const [value, group] of [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      const selected = entries.filter((entry) => route.field === null || matcherSelects(entry.matcher, value));
      const counts = Object.fromEntries(entries.map((entry) => [entry.index, group.filter((item) => item.start.index === entry.index).length]));
      const firings = selected.map((entry) => counts[entry.index]);
      let good = selected.length > 0 && firings[0] > 0 && firings.every((count) => count === firings[0])
        && entries.every((entry) => selected.includes(entry) || counts[entry.index] === 0)
        && new Set(selected.map((entry) => entry.command)).size === selected.length;
      /** @type {string[]} */
      const reasons = [];
      if (claudeStart && value === 'clear') {
        if (firings[0] > 1) { good = false; reasons.push(`duplicate clear (${firings[0]} invocations)`); }
        const ids = new Set(group.map((inv) => sessionIdIn(inv.payload.value)));
        if (ids.has(null)) { good = false; reasons.push('missing clear session_id'); }
        else if (ids.size !== 1) { good = false; reasons.push(`conflicting clear session_ids ${JSON.stringify([...ids])}`); }
        else if (priorMissingId) { good = false; reasons.push('prior startup/resume missing session_id'); }
        else if (priorStartIds.has([...ids][0])) { good = false; reasons.push('clear reused prior session_id'); }
      } else if (claudeStart && value === 'compact' && knownStartIds.size > 0) {
        if (group.some((inv) => { const id = sessionIdIn(inv.payload.value); return id === null || !knownStartIds.has(id); })) {
          good = false; reasons.push('compact session_id not in known sessions');
        }
      }
      const item = caseOf(route, cases, group[0].payload.value);
      if (item && good) shown.set(item.name, shown.get(item.name) + firings[0]);
      const detail = reasons.length ? ` (${reasons.join('; ')})` : '';
      const line = `${route.event} ${route.field ?? 'event'}=${value} expected ${JSON.stringify(selected.map((entry) => entry.index))} fired ${JSON.stringify(counts)}${item ? ` case ${item.name}` : ' (outside the route)'}${detail}`;
      if (good) checks.push(`${line} PASS`); else fail(line);
    }
    for (const [name, count] of shown) {
      if (count > 0) checks.push(`case ${name}: ${count} invocations PASS`);
      else if (notApplicable.includes(name)) checks.push(`case ${name}: not applicable in ${mode} mode`);
      else fail(`case ${name}: not shown`);
    }
    const shapes = invocations.filter((item) => caseOf(route, cases, item.payload.value)).map((item) => ({
      case: caseOf(route, cases, item.payload.value)?.name, bytes: item.payload.bytes, keys: Object.keys(item.payload.value).sort() }));
    reports.push({ runDir, version: recorded, mode: probe.mode ?? null, checks, cases: [...shown].filter(([, count]) => count > 0).map(([name]) => name),
      payloads: [...new Map(shapes.map((shape) => [JSON.stringify(shape), shape])).values()] });
  }
  return { ok, reports };
}

/**
 * Stub reply and session programs for `run --program`. `routes` elicits the six other Claude routes in one
 * startup session: UserPromptSubmit, PreToolUse for Bash and AskUserQuestion, Notification permission_prompt
 * and idle_prompt, StopFailure (a 400 from the stub) and SessionEnd. Print mode cannot show a permission or
 * idle prompt, so its Notification cases stay unshown and their verdicts fail.
 */
export const PROGRAMS = {
  routes: {
    replies: [
      { tool: 'Bash', input: { command: 'touch selection-probe-routes.txt', description: 'selection probe' } },
      { text: 'selection routes turn done' },
      { tool: 'AskUserQuestion', input: { questions: [{ question: 'Which selection option?', header: 'Selection',
        options: [{ label: 'First', description: 'the first option' }, { label: 'Second', description: 'the second option' }], multiSelect: false }] } },
      { error: 400 },
    ],
    print: [{ prompt: 'selection routes: run the command' }, { prompt: 'selection routes: ask, then fail', resume: true, allowFailure: true }],
    /** @param {any} ctx */
    async interactive(ctx) {
      await ctx.waitFor('prompt ready', ctx.has('for shortcuts'), 60000);
      await ctx.submit('selection routes: run the command');
      await ctx.waitFor('permission prompt', ctx.has('Do you want to proceed'), 90000);
      await ctx.waitFor('permission_prompt payload', ctx.payload('Notification', { notification_type: 'permission_prompt' }), 60000);
      await ctx.keys('Enter');
      await ctx.waitFor('turn done', ctx.has('selection routes turn done'), 90000);
      await ctx.waitFor('idle_prompt payload', ctx.payload('Notification', { notification_type: 'idle_prompt' }), 300000);
      await ctx.waitFor('prompt ready', ctx.has('for shortcuts'), 120000);
      await ctx.submit('selection routes: ask');
      await ctx.waitFor('AskUserQuestion payload', ctx.payload('PreToolUse', { tool_name: 'AskUserQuestion' }), 90000);
      await ctx.delay(2000);
      await ctx.keys('Escape');
      await ctx.waitFor('prompt ready', ctx.has('for shortcuts'), 120000);
      await ctx.submit('selection routes: fail');
      await ctx.waitFor('StopFailure payload', ctx.payload('StopFailure', {}), 120000);
      await ctx.waitFor('prompt ready', ctx.has('for shortcuts'), 120000);
    },
  },
};

/**
 * Prepare a selection run from a settings file and drive the harness through it: the default program (one
 * startup turn and one resumed turn, Claude Code only) or a named program, in one session mode. probe.json
 * records the side, sleep, mode and program (and harness for Codex).
 * agy runs its own conversation program (runAgySelection); `harnessBin`, `relay`, `hostEnv`, `harnessExec`, `network` and
 * `turnTiming` are agy's (the last three for tests).
 * @param {{settings: string, output: string, side: string, mode: string, harness?: string, program?: string|null, sleep?: number, claude?: string, codex?: string,
 *   harnessBin?: string, relay?: string, hostEnv?: Record<string, string|undefined>, harnessExec?: (binary: string) => string[], network?: () => string[],
 *   turnTiming?: {quietMs?: number, limitMs?: number}}} options
 */
export async function runSelection({ settings, output, side, mode, harness = 'claude-code', program: name = null, sleep = 0, claude, codex,
  harnessBin, relay = ROOT, hostEnv = process.env, harnessExec, network, turnTiming }) {
  requireThat(SELECTION_HARNESSES.includes(harness), '--harness must be claude-code, codex or agy');
  if (harness === 'agy') return runAgySelection({ settings, output, side, mode, program: name, sleep, harnessBin, relay, hostEnv, harnessExec, network, turnTiming });
  requireThat(['interactive', 'print'].includes(mode), 'run needs --mode interactive or print');
  if (harness === 'codex') {
    requireThat(name === 'routes', 'codex selection requires --program routes');
    const result = prepareSelection({ settings: resolve(settings), output, side, sleep, harness: 'codex' });
    writeJson(join(result.runDir, 'probe.json'), { harness: 'codex', side, sleep, mode, program: 'routes' });
    await runCodexTurns({ runDir: result.runDir, codex, label: side, mode, sleep });
    return result;
  }
  requireThat(name === null || Object.hasOwn(PROGRAMS, name), `unknown --program; choose from ${Object.keys(PROGRAMS).join(', ')}`);
  const result = prepareSelection({ settings: resolve(settings), output, side, sleep });
  const program = name === null ? null : PROGRAMS[/** @type {keyof typeof PROGRAMS} */ (name)];
  const expectedEntries = readJson(join(result.runDir, 'expected-entries.json'));
  const clear = program === null && mode === 'interactive' && sessionStartSelectsClear(expectedEntries.SessionStart ?? []);
  writeJson(join(result.runDir, 'probe.json'), { side, sleep, mode, program: name ?? 'default', ...(clear ? { clear: true } : {}) });
  const defaultReplies = clear
    ? [{ text: 'selection first turn done' }, { text: 'selection resumed turn done' }, { text: 'selection cleared turn done' }, { text: 'unexpected fourth answer' }]
    : [{ text: 'selection first turn done' }, { text: 'selection resumed turn done' }, { text: 'unexpected third answer' }];
  await runClaudeTurns({ runDir: result.runDir, mode, claude, label: side,
    replies: program?.replies ?? defaultReplies,
    ...(program ? { program } : { clear }), sleep });
  return result;
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (command === 'record') { recordSelection(argv); return 0; }
  if (command === 'prepare' || command === 'run') {
    const { values } = parseArgs({ args: argv, options: { settings: { type: 'string' }, output: { type: 'string' }, side: { type: 'string' }, sleep: { type: 'string' },
      harness: { type: 'string' }, relay: { type: 'string' },
      ...(command === 'run' ? { mode: { type: 'string' }, claude: { type: 'string' }, codex: { type: 'string' }, program: { type: 'string' }, 'harness-bin': { type: 'string' } } : {}) } });
    requireThat(values.settings && values.output && values.side, `${command} needs --settings, --output and --side`);
    const sleep = Number(values.sleep ?? 0), harness = values.harness ?? 'claude-code';
    requireThat(harness === 'agy' || (values.relay === undefined && values['harness-bin'] === undefined), '--relay and --harness-bin are agy options');
    const relay = resolve(values.relay ?? ROOT);
    /** The candidate's planHooks and relay entry, which agy's planned relay lines come from. */
    const candidate = async () => ({ planHooks: (await import(pathToFileURL(join(relay, 'src/install/hooks.js')).href)).planHooks, relayBin: join(relay, 'bin/relay.js') });
    const result = command === 'run'
      ? await runSelection({ settings: values.settings, output: values.output, side: values.side, mode: values.mode, harness, program: values.program ?? null, sleep,
        claude: values.claude, codex: values.codex, harnessBin: values['harness-bin'], relay })
      : prepareSelection({ settings: resolve(values.settings), output: values.output, side: values.side, sleep, harness, ...(harness === 'agy' ? await candidate() : {}) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  if (command === 'verdict') {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
      sleep: { type: 'string' }, route: { type: 'string' }, version: { type: 'string' }, mode: { type: 'string' }, harness: { type: 'string' } } });
    requireThat(positionals.length > 0, 'verdict needs RUN_DIR...');
    const runDirs = positionals.map((dir) => resolve(dir)), sleep = Number(values.sleep ?? 0);
    if (values.harness === 'agy') {
      requireThat(values.route === undefined && values.version === undefined && values.mode === undefined && values.sleep === undefined,
        'the agy verdict takes no --route, --version, --mode or --sleep: it judges SessionStart and Stop per conversation');
      let ok = true;
      for (const runDir of runDirs) {
        const report = judgeAgySelection(runDir, { expected: agyConversations(runDir) });
        for (const [event, run] of Object.entries(report.routes)) {
          process.stdout.write(`${basename(runDir)} (${event}, ${run.version} ${run.mode}) | ${run.checks.join(' | ')}\n`);
          process.stdout.write(`  payloads ${JSON.stringify(run.payloads)}\n`);
        }
        ok &&= report.ok;
      }
      process.stdout.write(`${ok ? 'ALL PASS' : 'SOME FAIL'}\n`);
      return ok ? 0 : 1;
    }
    if (values.route !== undefined) {
      const report = judgeRoute(runDirs, { route: values.route, version: values.version ?? '', mode: values.mode ?? '', sleep, harness: values.harness });
      for (const run of report.reports) {
        process.stdout.write(`${basename(run.runDir)} (${values.route}, ${run.version} ${run.mode}) | ${run.checks.join(' | ')}\n`);
        process.stdout.write(`  payloads ${JSON.stringify(run.payloads)}\n`);
      }
      process.stdout.write(`${report.ok ? 'ALL PASS' : 'SOME FAIL'}\n`);
      return report.ok ? 0 : 1;
    }
    requireThat(values.version === undefined && values.mode === undefined && values.harness === undefined, '--version, --mode and --harness need --route');
    const report = judgeSelection(runDirs, { sleep });
    for (const run of report.reports) {
      process.stdout.write(`${basename(run.runDir)} | ${run.checks.join(' | ')}\n`);
      process.stdout.write(`  SessionStart payloads ${JSON.stringify(run.payloads)}\n`);
    }
    process.stdout.write(`${report.ok ? 'ALL PASS' : 'SOME FAIL'}\n`);
    return report.ok ? 0 : 1;
  }
  if (command === 'map') {
    requireThat(argv.length === 4, 'map needs MANIFEST_SET BASELINE_RUN CANDIDATE_RUN ROUTE');
    const [manifest, baselineRun, candidateRun, event] = argv;
    const report = mapSelection({ manifest: resolve(manifest), baselineRun: resolve(baselineRun), candidateRun: resolve(candidateRun), event });
    for (const item of report.cases) {
      const mapping = Object.entries(item.baseline.mapping).map(([name, branches]) => `${name}=${branches.join(',')}`).join(' ');
      process.stdout.write(`${event} [${item.case}] baseline: entries ${JSON.stringify(item.baseline.entries)} -> branches ${mapping} ${item.baseline.ok ? 'PASS' : 'FAIL'}\n`);
      process.stdout.write(`${event} [${item.case}] candidate: entries ${JSON.stringify(item.candidate.entries)} -> candidate relay + retained ${JSON.stringify(item.candidate.expected)} ${item.candidate.ok ? 'PASS' : 'FAIL'}\n`);
    }
    if (report.candidateOnly !== null) process.stdout.write(`${event} candidate-only: ${report.candidateOnly} inside the candidate relay\n`);
    process.stdout.write(`${report.ok ? 'ALL PASS' : 'SOME FAIL'}\n`);
    return report.ok ? 0 : 1;
  }
  throw new Error('expected prepare, run, verdict, map or record');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.exitCode = await main(); }
  catch (error) { process.stderr.write(`selection.mjs: ${error.message}\n`); process.exitCode = 2; }
}
