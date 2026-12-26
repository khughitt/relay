import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile, appendFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateSubscribers } from '../../src/subscribers.js';
import { bindingsFor, planHooks, selectBindings } from '../../src/install/hooks.js';
import { mergeQualification, parseQualification, qualifyBinding, qualifyInstall, qualifyRoutes, requiredRoutes, routeGaps } from '../../src/install/qualification.js';
import { planClaudeCode } from '../../src/install/claude-code.js';
import { planCodex } from '../../src/install/codex.js';
import { pairDigests, relayPairs } from '../../src/install/pair.js';
import { subscriberConfig } from '../fixtures/relay-state.js';
import { COMMIT, DIGEST, buildChecks, qualificationFor, registryRoutes } from '../fixtures/qualification.js';
import { relayCopy } from '../fixtures/relay-copy.js';

const subscribers = (...entries) => validateSubscribers(subscriberConfig(entries));
const subscriber = (over) => ({ name: 'g', role: 'guard', kinds: null, harnesses: ['claude-code', 'codex'], tools: null, nativeEvents: null, argv: ['ops-guard'], timeoutMs: 1000, ...over });
const target = (over = {}) => ({ harness: 'claude-code', version: '2.1.322', mode: 'interactive', platform: process.platform, relayCommit: COMMIT, configDigest: DIGEST, ...over });
const doc = (routes, over = {}) => qualificationFor({ harness: 'claude-code', version: '2.1.322', routes, ...over });
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('selected events install alone: SessionStart qualifies while Stop and SubagentStop stay unqualified', () => {
  const config = subscribers(subscriber({ kinds: ['turn-end', 'child-stop'], harnesses: ['codex'] }), subscriber({ name: 'n', role: 'notice', kinds: ['session-start'], argv: ['notice'] }));
  const selected = selectBindings('codex', ['SessionStart']);
  const qualification = parseQualification(JSON.stringify(qualificationFor({ harness: 'codex', version: '0.167.2',
    routes: [{ event: 'SessionStart', role: 'notice', outerMs: 600000, contextLimit: 10000 }] })));
  const codexTarget = target({ harness: 'codex', version: '0.167.2' });
  const selectedPlan = qualifyInstall({ harness: 'codex', subscribers: config, bindings: selected, qualification, target: codexTarget });
  assert.equal(selectedPlan.events.join(','), 'SessionStart');
  assert.throws(() => qualifyInstall({ harness: 'codex', subscribers: config, bindings: bindingsFor('codex'), qualification, target: codexTarget }),
    { code: 'UNQUALIFIED_ROUTE', message: /unqualified route \(codex,SubagentStart,registry,600000\): selection is unknown/ });
  assert.throws(() => qualifyInstall({ harness: 'codex', subscribers: config, bindings: selected, qualification: null, target: codexTarget }),
    { code: 'UNQUALIFIED_ROUTE', message: /--qualification/ });
  assert.throws(() => selectBindings('codex', ['Nope']), { code: 'INVALID_CONFIG', message: /Nope/ });
  assert.throws(() => selectBindings('codex', ['Stop', 'Stop']), { code: 'INVALID_CONFIG', message: /once/ });
});

const PRIOR = { node: '/prior/node', relay: '/prior/relay/bin/relay.js', subscribers: '/prior/config/subscribers.json' };
const NEXT = { node: '/next/node', relay: '/next/relay/bin/relay.js', subscribers: '/next/config/subscribers.json' };
function claudeSettings() {
  const prior = JSON.parse(planHooks({ text: '{"hooks":{}}', harness: 'claude-code', relayBin: PRIOR.relay, nodeBin: PRIOR.node, subscribersPath: PRIOR.subscribers }));
  prior.hooks.PreToolUse.push({ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: '/opt/native/ask-hook' }] },
    { matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: `'${PRIOR.node}' '${PRIOR.relay}' ask --harness claude-code --handback PreToolUse`, timeout: 86400 }] },
    { matcher: '*', hooks: [{ type: 'command', command: '/usr/local/bin/ops-guard' }] });
  return `${JSON.stringify(prior, null, 2)}\n`;
}

test('a selected-event plan changes only that event and byte-preserves ask, native and unselected relay lines', () => {
  const text = claudeSettings(), config = subscribers(subscriber({ kinds: ['before-tool'] }));
  const qualification = parseQualification(JSON.stringify(doc(registryRoutes(selectBindings('claude-code', ['SessionStart'])))));
  const plan = (over) => planClaudeCode({ target: '/settings.json', text, relayBin: NEXT.relay, nodeBin: NEXT.node, subscribersPath: NEXT.subscribers,
    subscribers: config, events: ['SessionStart'], qualification, identity: target(), ...over });
  const artifact = plan(), before = JSON.parse(text).hooks, after = JSON.parse(artifact.changes[0].after).hooks;
  assert.deepEqual(Object.keys(artifact).sort(), ['changes', 'evidence', 'harness', 'schema'], 'the artifact keeps the previous release\'s format');
  for (const event of Object.keys(before).filter((e) => e !== 'SessionStart')) assert.deepEqual(after[event], before[event], event);
  const askEntriesBefore = before.PreToolUse.filter((e) => e.matcher === 'AskUserQuestion'), askEntriesAfter = after.PreToolUse.filter((e) => e.matcher === 'AskUserQuestion');
  assert.deepEqual(askEntriesAfter, askEntriesBefore);
  assert.ok(after.PreToolUse.some((e) => e.hooks[0].command === '/usr/local/bin/ops-guard'), 'a native policy line stays though its basename is a subscriber');
  assert.match(after.SessionStart[0].hooks[0].command, new RegExp(`^'${NEXT.node}' '${NEXT.relay}' hook --harness claude-code .*--subscribers '${NEXT.subscribers}' SessionStart$`));
  assert.deepEqual(relayPairs({ harness: 'claude-code', text: artifact.changes[0].after }).map((p) => [p.relay, p.events.includes('SessionStart')]),
    [[NEXT.relay, true], [PRIOR.relay, false]], 'pairs in first-seen order: SessionStart leads the settings');
  assert.throws(() => plan({ qualification: null }), { code: 'UNQUALIFIED_ROUTE' });
  assert.throws(() => plan({ events: undefined, subscribers: subscribers() }), { code: 'UNQUALIFIED_ROUTE', message: /unqualified route \(claude-code,UserPromptSubmit,registry/ }, 'omitted events must all qualify');
  assert.throws(() => plan({ subscribersPath: PRIOR.subscribers }), { code: 'PAIR_NOT_RETAINED', message: /prior/ }, 'a new relay never takes over the prior config path');
});

test('the Codex planner gates its bindings the same way', () => {
  const qualification = parseQualification(JSON.stringify(qualificationFor({ harness: 'codex', version: '0.167.2', routes: registryRoutes(bindingsFor('codex')) })));
  const artifact = planCodex({ target: '/codex/hooks.json', text: '{"hooks":{}}', relayBin: NEXT.relay, nodeBin: NEXT.node, subscribersPath: NEXT.subscribers,
    subscribers: subscribers(), qualification, identity: target({ harness: 'codex', version: '0.167.2' }) });
  assert.equal(Object.keys(JSON.parse(artifact.changes[0].after).hooks).length, bindingsFor('codex').length);
  // A later Codex version carries the record's contract cells, with one warning per route, except
  // on Stop and SubagentStop, whose retry proof is never carried; an earlier one has no
  // observation to carry and refuses.
  const later = target({ harness: 'codex', version: '0.168.0' });
  const carryable = bindingsFor('codex').filter((b) => b.event !== 'Stop' && b.event !== 'SubagentStop').map((b) => b.event);
  const warnings = [];
  planCodex({ target: '/codex/hooks.json', text: '{"hooks":{}}', relayBin: NEXT.relay, nodeBin: NEXT.node, subscribersPath: NEXT.subscribers,
    subscribers: subscribers(), events: carryable, qualification, identity: later, warn: (w) => warnings.push(w) });
  assert.equal(warnings.length, carryable.length);
  assert.match(warnings[0], /at codex 0\.168\.0 interactive is admitted on carried evidence: selection from 0\.167\.2/);
  assert.throws(() => planCodex({ target: '/codex/hooks.json', text: '{"hooks":{}}', relayBin: NEXT.relay, nodeBin: NEXT.node, subscribersPath: NEXT.subscribers,
    subscribers: subscribers(), qualification, identity: later }), { code: 'UNQUALIFIED_ROUTE', message: /\(codex,Stop,registry,600000\): a fail-closed Stop route needs retryFlag passed, observed at 0\.168\.0 interactive; it is carried from 0\.167\.2/ });
  assert.throws(() => planCodex({ target: '/codex/hooks.json', text: '{"hooks":{}}', relayBin: NEXT.relay, nodeBin: NEXT.node, subscribersPath: NEXT.subscribers,
    subscribers: subscribers(), qualification, identity: target({ harness: 'codex', version: '0.166.0' }) }), { code: 'UNQUALIFIED_ROUTE', message: /unknown at 0\.166\.0/ });
});

test('qualifyRoutes admits routes a consumer names itself, with the same routes and carried warnings as qualifyInstall', () => {
  const config = subscribers(), bindings = selectBindings('claude-code', ['UserPromptSubmit', 'SessionEnd']);
  const routes = requiredRoutes({ harness: 'claude-code', subscribers: config, bindings });
  const qualification = parseQualification(JSON.stringify(doc(routes, { version: '2.1.321' })));
  const install = qualifyInstall({ harness: 'claude-code', subscribers: config, bindings, qualification, target: target() });
  const merged = mergeQualification(qualification, []);
  const named = qualifyRoutes({ harness: 'claude-code', qualification: merged, routes, target: target() });
  assert.deepEqual(named, { routes: install.routes, warnings: install.warnings });
  assert.equal(named.warnings.length, 2);
  assert.match(named.warnings[0], /^route \(claude-code,UserPromptSubmit,registry,600000\) at claude-code 2\.1\.322 interactive is admitted on carried evidence: selection from 2\.1\.321/);
  assert.deepEqual(qualifyRoutes({ harness: 'claude-code', qualification: merged, routes: [], target: target() }), { routes: [], warnings: [] });
  assert.throws(() => qualifyRoutes({ harness: 'claude-code', qualification: merged, routes, target: target({ version: '2.1.320' }) }), { code: 'UNQUALIFIED_ROUTE', message: /unknown at 2\.1\.320/ });
  assert.throws(() => qualifyRoutes({ harness: 'codex', qualification: merged, routes, target: target({ harness: 'codex' }) }), { code: 'UNQUALIFIED_ROUTE', message: /qualification is for claude-code/ });
  assert.throws(() => qualifyRoutes({ harness: 'claude-code', qualification: merged, routes, target: undefined }), { code: 'INVALID_CONFIG' });
});

test('the shipped qualification fixture is a valid schema-2 contract with owned gaps', () => {
  const fixture = readFileSync(new URL('../fixtures/hook-qualification.json', import.meta.url), 'utf8');
  const parsed = parseQualification(fixture), merged = mergeQualification(parsed, []);
  assert.equal(parsed.harness, 'agy');
  const [block] = parsed.contract, [build] = parsed.build;
  assert.ok(block.routes.length >= 1);
  for (const route of build.routes) {
    assert.throws(() => qualifyBinding(merged, route, { harness: 'agy', version: block.version, mode: block.sessionMode, platform: block.platform,
      relayCommit: build.relayCommit, configDigest: /** @type {string} */ (build.configDigest) }), { code: 'UNQUALIFIED_ROUTE', message: /owner/ });
  }
  assert.deepEqual(buildChecks('agy', { event: 'SessionStart', role: 'registry' }).cleanup, { status: 'not-applicable', evidence: [] });
});

// Two separately versioned relay installations, laid out as npm installs one: the prior pair
// stays runnable and restorable while the new pair is cut over, partially, beside it.
async function configAt(dir, value = subscriberConfig([])) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'subscribers.json'); await writeFile(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  return file;
}

test('rollback by the retained prior binary restores the exact prior pair after a partial cutover', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'relay-pair-')); t.after(() => rm(home, { recursive: true, force: true }));
  const commitA = '1'.repeat(40), commitB = '2'.repeat(40);
  const relayA = await relayCopy(join(home, '.local/share/relay/vA'), commitA), relayB = await relayCopy(join(home, '.local/share/relay/vB'), commitB);
  const configA = await configAt(join(home, '.config/relay/vA')), configB = await configAt(join(home, '.config/relay/vB'));
  const oldConfig = await configAt(join(home, '.config/relay/schema1'), { schema: 1, subscribers: [] });
  const bin = join(home, 'bin'); await mkdir(bin);
  await writeFile(join(bin, 'codex'), '#!/bin/sh\nprintf "%s\\n" "codex-cli 0.167.2"\n', { mode: 0o700 });
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: home };
  const run = (relay, args) => spawnSync(process.execPath, [relay, ...args], { encoding: 'utf8', env, timeout: 20000, killSignal: 'SIGKILL' });
  const hooks = join(home, '.codex', 'hooks.json'); await mkdir(join(home, '.codex'));
  const original = planHooks({ text: '{"hooks":{}}\n', harness: 'codex', relayBin: relayA, nodeBin: process.execPath, subscribersPath: configA });
  await writeFile(hooks, original);
  const [prior] = relayPairs({ harness: 'codex', text: original }), previous = pairDigests(prior);
  assert.deepEqual([prior.relay, prior.subscribers, prior.node], [relayA, configA, process.execPath]);
  const configDigest = sha256(await readFile(configB));
  const qualification = join(home, 'qualification.json');
  await writeFile(qualification, JSON.stringify(qualificationFor({ harness: 'codex', version: '0.167.2', relayCommit: commitB, configDigest,
    routes: registryRoutes(selectBindings('codex', ['SessionStart'])) })));
  const install = (config, artifact, extra = []) => run(relayB, ['install', '--harness', 'codex', '--subscribers', config, '--target', hooks, '--node', process.execPath,
    '--qualification', qualification, '--session-mode', 'interactive', '--event', 'SessionStart', ...extra, '--artifact', artifact, '--apply']);

  const legacy = install(oldConfig, join(home, 'legacy.json'));
  assert.equal(legacy.status, 1); assert.match(legacy.stderr, /schema 1 is no longer read; migrate/, 'new binary with the old config is diagnosed');
  const shared = install(configA, join(home, 'shared.json'));
  assert.equal(shared.status, 1); assert.match(shared.stderr, /PAIR_NOT_RETAINED/, 'the prior config is never handed to the new binary');
  assert.equal(await readFile(hooks, 'utf8'), original);
  const unpinned = await relayCopy(join(home, '.local/share/relay/vC'), null);
  const unknown = run(unpinned, ['install', '--harness', 'codex', '--subscribers', configB, '--target', hooks, '--node', process.execPath,
    '--qualification', qualification, '--session-mode', 'interactive', '--event', 'SessionStart']);
  assert.equal(unknown.status, 1); assert.match(unknown.stderr, /UNQUALIFIED_ROUTE: .*relay commit/);
  const wrong = await relayCopy(join(home, '.local/share/relay/vD'), '3'.repeat(40));
  const mismatched = run(wrong, ['install', '--harness', 'codex', '--subscribers', configB, '--target', hooks, '--node', process.execPath,
    '--qualification', qualification, '--session-mode', 'interactive', '--event', 'SessionStart']);
  assert.equal(mismatched.status, 1); assert.match(mismatched.stderr, /UNQUALIFIED_ROUTE: .*relayCommit/);

  const cutover = join(home, 'cutover.json'), applied = install(configB, cutover);
  assert.equal(applied.status, 0, applied.stderr);
  const pairs = run(relayB, ['pairs', '--harness', 'codex', '--target', hooks]);
  assert.equal(pairs.status, 0, pairs.stderr);
  const listed = JSON.parse(pairs.stdout);
  assert.deepEqual(listed.map((p) => [p.relay, p.subscribers, p.events.includes('SessionStart')]), [[relayB, configB, true], [relayA, configA, false]], 'partial cutover: SessionStart alone moved');
  assert.deepEqual(listed[1], { ...previous, events: listed[1].events });

  const rollback = run(relayA, ['rollback', '--artifact', cutover]);
  assert.deepEqual([rollback.status, rollback.stdout, rollback.stderr], [0, '', '']);
  const restoredSettings = await readFile(hooks, 'utf8');
  assert.equal(restoredSettings, original);
  const [restored] = relayPairs({ harness: 'codex', text: restoredSettings }), rollbackResult = pairDigests(restored);
  assert.equal(rollbackResult.binaryDigest, previous.binaryDigest);
  assert.equal(rollbackResult.configDigest, previous.configDigest);
  assert.equal(rollbackResult.nodeDigest, previous.nodeDigest);
  const again = run(relayA, ['rollback', '--artifact', cutover]);
  assert.deepEqual([again.status, await readFile(hooks, 'utf8')], [0, original], 'an already-restored target is skipped');

  const second = join(home, 'second.json');
  assert.equal(install(configB, second).status, 0);
  await appendFile(hooks, ' ');
  const drifted = await readFile(hooks, 'utf8'), refused = run(relayA, ['rollback', '--artifact', second]);
  assert.equal(refused.status, 1); assert.match(refused.stderr, /TARGET_DRIFT/);
  assert.equal(await readFile(hooks, 'utf8'), drifted);

});

test('addressed Stop remains a guard and cannot borrow an older composition or mode qualification', () => {
  const required = subscriber({ kinds: ['turn-end'], harnesses: ['claude-code'], nativeEvents: ['Stop'] });
  const addressed = { ...required, name: 'addressed', purpose: 'addressed-delivery', argv: ['relay', 'addressed', 'stop'] };
  const config = subscribers(required, addressed);
  const oldConfig = subscribers(required);
  const shaConfig = (value) => sha256(JSON.stringify(value));
  const bindings = selectBindings('claude-code', ['Stop']);
  const routes = bindings.map(({ event, outerMs }) => ({ event, outerMs, role: 'guard' }));
  const install = (qualification, forTarget) => qualifyInstall({ harness: 'claude-code', subscribers: config, bindings, qualification, target: forTarget });
  const candidate = target({ configDigest: shaConfig(config) });
  const old = parseQualification(JSON.stringify(doc(routes, { configDigest: shaConfig(oldConfig) })));
  assert.throws(() => install(old, candidate), { code: 'UNQUALIFIED_ROUTE', message: /configDigest/ });
  const exact = parseQualification(JSON.stringify(doc(routes, { configDigest: shaConfig(config) })));
  assert.deepEqual(install(exact, candidate).routes.map(({ role }) => role), ['guard']);
  assert.throws(() => install(exact, { ...candidate, mode: 'print' }), { code: 'UNQUALIFIED_ROUTE', message: /unknown at 2\.1\.322 print/ });
});

const STOP = { event: 'Stop', role: 'guard', outerMs: 20000, contextLimit: 10000 };
const START = { event: 'SessionStart', role: 'notice', outerMs: 20000, contextLimit: 10000, cases: ['startup', 'resume', 'clear'] };
const OWNER = 'relay-aaaaaa';
const unknownBuild = (reason) => ({ status: 'unknown', evidence: [reason], owner: OWNER });
const unknownCell = (reason) => ({ status: 'unknown', at: '2026-12-01T00:00:00Z', evidence: [reason], owner: OWNER });
/** A one-route document after `change`, merged as admission merges it. */
function mergedFor(route, change = () => {}, over = {}) {
  const value = doc([route], over);
  change({ build: value.build[0].routes[0], entry: value.build[0], contract: value.contract[0].routes[0], value });
  return mergeQualification(parseQualification(JSON.stringify(value)), []);
}
const checksOf = (result) => result.gaps.map((gap) => gap.check);

test('routeGaps lists the missing build and contract proofs together', () => {
  // Break caught: stopping at the absent build entry hides a harness proof that is also missing until after the measurement.
  const merged = mergedFor(STOP, ({ value, contract }) => {
    value.build = [];
    contract.decode = unknownCell('no timed input'); contract.liveDelivery = unknownCell('no model request');
  });
  const result = routeGaps(merged, STOP, target());
  assert.deepEqual(checksOf(result), ['failure', 'cleanup', 'latency', 'policyEquivalence', 'decode', 'liveDelivery']);
  assert.deepEqual(result.gaps.map((gap) => gap.code), ['missing', 'missing', 'missing', 'missing', 'unknown', 'unknown']);
  assert.match(result.gaps[0].reason, /^no build result at the installation's relayCommit a{40} \(the record has none\)$/);
  assert.match(result.gaps[4].reason, /^decode is unknown at 2\.1\.322 interactive: owner relay-aaaaaa, .*no timed input$/);
  assert.equal(result.gaps[4].owner, OWNER);
  assert.equal(result.admitted, null);
  assert.deepEqual(result.cases, ['all'], 'the observed cases are named although the route has gaps');
});

test('a registry route with no build entry misses only the checks it needs', () => {
  const route = { event: 'UserPromptSubmit', role: 'registry', outerMs: 20000 };
  assert.deepEqual(checksOf(routeGaps(mergedFor(route, ({ value }) => { value.build = []; }), route, target())), ['failure', 'latency']);
});

test('routeGaps names every failed build check of the matching entry', () => {
  const merged = mergedFor(STOP, ({ build }) => { build.latency = unknownBuild('not timed'); build.policyEquivalence = unknownBuild('not replayed'); });
  const { gaps } = routeGaps(merged, STOP, target());
  assert.deepEqual(gaps, [
    { check: 'latency', code: 'not-passed', reason: `latency is unknown (owner ${OWNER}): not timed`, owner: OWNER },
    { check: 'policyEquivalence', code: 'not-passed', reason: `policyEquivalence is unknown (owner ${OWNER}): not replayed`, owner: OWNER },
  ]);
});

test('routeGaps lists a latency budget and an uncovered case beside another failed build check', () => {
  // Break caught: returning at the first failed build check hides that the timed run also covers too little.
  const merged = mergedFor(START, ({ build }) => {
    build.cases = ['startup', 'resume']; build.policyEquivalence = unknownBuild('not replayed');
    build.latency = { status: 'passed', evidence: ['host=host-a outerMs=30000 p95 within bound'] };
  });
  const { gaps } = routeGaps(merged, START, target());
  assert.deepEqual(gaps.map(({ check, code }) => [check, code]), [['policyEquivalence', 'not-passed'], ['latency', 'budget'], ['latency', 'cases']]);
  assert.match(gaps[2].reason, /not clear, a case of this binding/);
});

test('one build route that fills the binding admits it, whatever another at a larger budget lacks', () => {
  const merged = mergedFor(STOP, ({ entry, build }) => {
    entry.routes.unshift({ ...structuredClone(build), outerMs: 20000, latency: unknownBuild('not timed') });
    entry.routes[1].outerMs = 10000; entry.routes[1].latency = { status: 'passed', evidence: ['host=host-a outerMs=10000 p95 within bound'] };
  });
  assert.deepEqual(routeGaps(merged, STOP, target()).gaps, []);
});

const REFUSALS = [
  ['no commit', STOP, () => {}, { relayCommit: 'c'.repeat(40) }, 'missing'],
  ['no digest', STOP, () => {}, { configDigest: 'd'.repeat(64) }, 'missing'],
  ['no platform', STOP, ({ entry }) => { entry.platform = 'other'; }, {}, 'missing'],
  ['no build route', STOP, ({ build }) => { build.outerMs = 30000; }, {}, 'missing'],
  ['build check', STOP, ({ build }) => { build.cleanup = unknownBuild('not probed'); }, {}, 'not-passed'],
  ['no host result', STOP, ({ build }) => { build.latency.evidence = ['p95 within bound']; }, {}, 'missing'],
  ['no named budget', STOP, ({ build }) => { build.latency.evidence = ['host=host-a p95 within bound']; }, {}, 'missing'],
  ['larger budget', STOP, ({ build }) => { build.latency.evidence = ['host=host-a outerMs=30000 p95 within bound']; }, {}, 'budget'],
  ['uncovered case', START, ({ build }) => { build.cases = ['startup', 'resume']; }, {}, 'cases'],
  ['unknown cell', STOP, ({ contract }) => { contract.selection = unknownCell('not run'); }, {}, 'unknown'],
  ['no cell', STOP, ({ value }) => { value.contract = []; }, {}, 'missing'],
  ['drift', STOP, ({ contract }) => { contract.nativeReply = { status: 'drift', at: '2026-12-01', evidence: ['reply ignored'] }; }, {}, 'drift'],
  ['carried retry flag', STOP, () => {}, { version: '2.1.323' }, 'not-observed'],
  ['no context limit', START, ({ contract }) => { contract.contextLimit = null; }, {}, 'context-limit'],
  ['small context limit', START, ({ contract }) => { contract.contextLimit = 9999; }, {}, 'context-limit'],
];

test('qualifyBinding throws exactly the first gap', () => {
  for (const [name, route, change, over, code] of REFUSALS) {
    const merged = mergedFor(route, change), at = target(over), { gaps, admitted } = routeGaps(merged, route, at);
    assert.equal(admitted, null, name);
    assert.equal(gaps[0].code, code, `${name}: ${gaps[0].reason}`);
    assert.throws(() => qualifyBinding(merged, route, at), (error) => {
      assert.equal(error.code, 'UNQUALIFIED_ROUTE', name);
      assert.equal(error.message, `unqualified route (claude-code,${route.event},${route.role},20000): ${gaps[0].reason}`, name);
      return true;
    }, name);
  }
});

test('a check carried from an earlier version is not a gap', () => {
  const result = routeGaps(mergedFor(START), START, target({ version: '2.1.323' }));
  assert.deepEqual(result.gaps, []);
  assert.equal(result.admitted?.checks.selection.provenance, 'carried');
  assert.match(result.warnings.join(), /is admitted on carried evidence: selection from 2\.1\.322/);
});

test('a route with gaps still warns of its carried checks, without calling it admitted', () => {
  // Break caught: a newer harness on an unmeasured candidate would show no sign that its proofs are carried.
  const { gaps, warnings } = routeGaps(mergedFor(STOP, ({ value }) => { value.build = []; }), STOP, target({ version: '2.1.323' }));
  assert.ok(gaps.some((gap) => gap.check === 'retryFlag' && gap.code === 'not-observed'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /has gaps and carried evidence: selection from 2\.1\.322/);
  assert.doesNotMatch(warnings[0], /admitted|retryFlag/, 'a carried check that is itself a gap is not also a warning');
});

test('an admitted route names its observed cases', () => {
  const merged = mergedFor(START), admitted = qualifyBinding(merged, START, target());
  assert.deepEqual(admitted.cases, ['startup', 'resume', 'clear']);
  admitted.cases.push('compact');
  assert.deepEqual(qualifyBinding(merged, START, target()).cases, ['startup', 'resume', 'clear'], 'a caller cannot change the record through the result');
});

test('routeGaps refuses a target of another harness instead of reporting gaps', () => {
  assert.throws(() => routeGaps(mergedFor(STOP), STOP, target({ harness: 'codex' })), { code: 'UNQUALIFIED_ROUTE', message: /the record is for claude-code/ });
});

const NOT_APPLICABLE = { status: 'not-applicable', evidence: [] };
const releaseEntry = (policyEquivalence, configDigest = null) => () => mergedFor(STOP, ({ entry, build }) => {
  entry.configDigest = configDigest; build.latency = configDigest === null ? NOT_APPLICABLE : build.latency; build.policyEquivalence = policyEquivalence;
});

test('an entry that names no composition may leave policy equivalence not-applicable', () => {
  assert.doesNotThrow(releaseEntry(NOT_APPLICABLE));
  assert.doesNotThrow(releaseEntry(unknownBuild('no composition to replay')), 'the entries already recorded still parse');
  assert.throws(releaseEntry({ status: 'unknown', evidence: ['no owner'] }), { code: 'INVALID_QUALIFICATION', message: /needs an owner/ });
  const registry = { event: 'UserPromptSubmit', role: 'registry', outerMs: 20000 };
  assert.throws(() => mergedFor(registry, ({ entry, build }) => { entry.configDigest = null; build.latency = NOT_APPLICABLE; build.policyEquivalence = unknownBuild('x'); }),
    { code: 'INVALID_QUALIFICATION', message: /must be not-applicable for this role and event/ });
});

test('an entry that names a composition still needs policy equivalence', () => {
  assert.throws(releaseEntry(NOT_APPLICABLE, DIGEST), { code: 'INVALID_QUALIFICATION', message: /policyEquivalence cannot be not-applicable/ });
});
