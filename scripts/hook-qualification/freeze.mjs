// Freeze one host's observed route and prepared synthetic fixtures for the qualification runner: one Claude
// Code route from its settings, or (--harness agy) agy's SessionStart and Stop from hq's agy hooks file and
// the subscriber composition hq renders for the cutover.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { matchSubscribers, validateSubscribers } from '../../src/subscribers.js';
import { agyGroup, bridgeLine, deployedAgyRelayBinding } from './agy-hooks.mjs';
import { checkAddition, checkNotices, checkObservers, checkRetainedWork, validateManifest, workLists } from './baseline.mjs';
import { renderTemplate } from './candidate-config.mjs';
import { packageFiles, packageListing } from './deployment.mjs';
import { commandWords, parseRelayHookCommand, sameHooksTable } from './hook-settings.mjs';
import { settingsRootCommit, settingsRootFile } from './settings-root.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const harness = 'claude-code';
const routes = new Map([
  // Donor-2: the deployed relay runs familiar, the claim guard and the refresh; turn-pause stays native.
  ['Stop', { kind: 'turn-end', matchers: [undefined], native: new Map([
    ['turn-pause', { args: ['--harness', harness, 'Stop'], branches: ['turn-pause'] }],
  ]) }],
  ['SessionStart', { kind: 'session-start', matchers: ['startup|resume', 'startup|resume|clear'], native: new Map([
    ['claude-sessionstart', { args: [], branches: ['claude-sessionstart.halt', 'claude-sessionstart.stale', 'claude-sessionstart.index-repair'] }],
    ['claude-profile', { args: [], branches: ['claude-profile'] }],
    ['capture-notice', { args: [], branches: ['capture-notice'] }],
  ]) }],
]);

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
function requireThat(ok, message) { if (!ok) throw new Error(message); }

function settingsIdentity(options, snapshot) {
  const repo = realpathSync(options.hq);
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '-C', repo, ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
  requireThat(git('rev-parse', '--show-toplevel') === repo, '--hq must name the hq checkout root');
  const frozen = options['settings-identity'] ? readJson(options['settings-identity']) : null;
  const source = options['settings-source'] ? readFileSync(options['settings-source'], 'utf8').trim() : null;
  if (source !== null) requireThat(isAbsolute(source), 'operator settings source must be an absolute path');
  const path = source === null ? frozen?.path : relative(repo, realpathSync(source));
  requireThat(typeof path === 'string' && path !== '' && path !== '.' && path === normalize(path)
    && !isAbsolute(path) && path !== '..' && !path.startsWith('../'), 'settings path must be relative to hq');
  // Wiring is the hooks table, not whole-file cleanliness: a changed effort level never refuses a capture.
  requireThat(sameHooksTable(readJson(join(repo, path)), JSON.parse(snapshot)), 'hq settings hooks table differs from the snapshot');
  // The checkout's commit and blob are recorded as context only.
  const commit = git('rev-parse', 'HEAD');
  const blob = git('rev-parse', `${commit}:${path}`);
  requireThat(git('cat-file', '-t', blob) === 'blob', 'hq settings path must name a committed file');
  const settings = { repository: 'hq', commit, path, blob, liveSha256: sha(snapshot) };
  if (source !== null) return { ...settings, source };
  requireThat(frozen.repository === 'hq' && frozen.liveSha256 === settings.liveSha256, 'settings identity does not match the snapshot');
  return typeof frozen.from === 'string' ? { ...settings, identityFrom: frozen.from } : settings;
}

function composition(snapshot, event, route) {
  const entries = snapshot.hooks?.[event];
  requireThat(Array.isArray(entries) && entries.length, `settings have no ${event} hooks`);
  const ordered = [];
  const seen = new Set();
  const groupMatchers = new Set();
  let deployed;
  for (const entry of entries) {
    requireThat(route.matchers.includes(entry.matcher) && Object.keys(entry).every((key) => ['matcher', 'hooks'].includes(key))
      && Array.isArray(entry.hooks) && entry.hooks.length, `${event} matcher or hook group differs from the route map`);
    groupMatchers.add(entry.matcher);
    for (const hook of entry.hooks) {
      requireThat(hook.type === 'command' && typeof hook.command === 'string'
        && (hook.timeout === undefined || (Number.isFinite(hook.timeout) && hook.timeout > 0))
        && Object.keys(hook).every((key) => ['type', 'command', 'timeout'].includes(key)), `${event} handler options require a new route mapping`);
      const words = commandWords(hook.command);
      const [program, ...args] = words;
      const name = basename(program);
      if (name === 'node') {
        const command = parseRelayHookCommand(words, { strict: true });
        const outerMs = Number(command?.outer);
        requireThat(!deployed && command && command.harness === harness && command.event === event
          && Number.isSafeInteger(outerMs) && outerMs >= 500, `unrecognized deployed relay ${event} command`);
        deployed = { entry: command.entry, config: command.config, outerMs };
        ordered.push('deployed-relay');
      } else {
        const mapping = route.native.get(name);
        requireThat(mapping && !seen.has(name) && isDeepStrictEqual(args, mapping.args), `${event} native composition differs at ${name}`);
        seen.add(name);
        ordered.push(...mapping.branches);
      }
    }
  }
  requireThat(groupMatchers.size === 1, `${event} matcher or hook group differs from the route map`);
  requireThat(deployed && seen.size === route.native.size, `${event} native composition or deployed relay differs from the route map`);
  return { deployed, ordered };
}

function capturePackage(source, target) {
  const files = packageFiles(source);
  requireThat(files.includes(join('bin', 'relay.js')), 'deployed package is missing bin/relay.js');
  const listing = files.map((file) => {
    const original = join(source, file), copy = join(target, file);
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(original, copy);
    return `${sha(readFileSync(copy))}  ${file}\n`;
  }).join('');
  const current = packageListing(source);
  requireThat(current === listing, 'the deployed package changed during capture');
  return listing;
}

// Each side of the comparison is judged by the relay that reads it: the deployed side by the bytes
// just captured (whose schema may be older than this checkout's), the candidate by this checkout.
async function deployedValidators(artifact) {
  const { validateSubscribers: validate, matchSubscribers: match } = await import(pathToFileURL(join(artifact, 'src', 'index.js')).href);
  requireThat(typeof validate === 'function' && typeof match === 'function', 'the deployed relay exports no subscriber validator');
  return { validate, match };
}

/** The configuration a relay would load from a fixture file: the file's own bytes are frozen, and a rendering of them,
 * with stand-in directories, is what its relay validates. Only a schema 3 file names directories to render. */
const rendered = (bytes) => JSON.parse(renderTemplate(bytes.toString('utf8'), { work: '/work', fixture: '/fixture' }));

async function freeze(options) {
  const template = readJson(options.template);
  requireThat(template.schema === 1 && Array.isArray(template.manifests) && template.manifests.length === 1, 'expected a schema-1 set with one route template');
  const [manifest] = template.manifests;
  const { event } = manifest;
  const route = routes.get(event);
  requireThat(route && manifest.harness === harness && manifest.baselineKind === 'deployed-relay-plus-native'
    && manifest.schedule?.kind === 'parallel' && manifest.fixture === 'fixture', 'unsupported route template');
  const snapshot = readFileSync(options.snapshot);
  const settings = settingsIdentity(options, snapshot);
  const { deployed, ordered } = composition(JSON.parse(snapshot), event, route);
  const { outerMs } = deployed;
  const rawConfig = readFileSync(deployed.config);

  const output = resolve(options.output), artifact = join(output, 'deployed-relay');
  mkdirSync(output, { mode: 0o700 });
  try {
    const packageList = capturePackage(dirname(dirname(deployed.entry)), artifact);
    const sides = { deployed: await deployedValidators(artifact), candidate: { validate: validateSubscribers, match: matchSubscribers } };
    const selection = { kind: route.kind, nativeEvent: event, harness };
    const liveConfig = sides.deployed.validate(JSON.parse(rawConfig));
    const liveSubscribers = sides.deployed.match(liveConfig, selection);
    const slug = event.toLowerCase(), deployedName = `deployed-${slug}.json`;
    const configs = new Map();
    const config = (name, side) => {
      requireThat(typeof name === 'string' && /^[\w.-]+\.json$/.test(name), 'fixture config needs a JSON basename');
      if (!configs.has(name)) configs.set(name, readFileSync(join(dirname(options.template), name)));
      return sides[side].validate(rendered(configs.get(name)));
    };
    const deployedFixture = config(deployedName, 'deployed');
    const candidateFixture = config(manifest.candidate.config, 'candidate');
    requireThat(sha(configs.get(manifest.candidate.config)) === manifest.candidate.configSha256, 'candidate config does not match the template digest');
    requireThat(config(manifest.noSubscriber.deployed, 'deployed').subscribers.length === 0
      && config(manifest.noSubscriber.candidate, 'candidate').subscribers.length === 0, 'no-subscriber configs must be empty');
    requireThat(!manifest.noSubscriber.speculative, `the ${event} route has no speculative no-subscriber condition`);
    const signature = (list) => list.map(({ name, role, registry, purpose }) => [name, role, registry, purpose]);
    requireThat(isDeepStrictEqual(signature(liveSubscribers), signature(deployedFixture.subscribers)), `${event} deployed subscriber composition differs from the fixture`);
    for (const [side, fixture] of [['deployed', deployedFixture], ['candidate', candidateFixture]]) {
      requireThat(sides[side].match(fixture, selection).length === fixture.subscribers.length, `fixture subscribers must all select ${event}`);
    }

    const configArg = `@CONFIG@/${deployedName}`;
    // Positional arguments preserve quoted paths after the runner substitutes its placeholders.
    const relayArgv = ['/bin/sh', '-c', '"$@"', 'relay', '@NODE@', '@DEPLOYED@', 'hook', '--harness', harness,
      '--outer-ms', String(outerMs), '--subscribers', configArg, event];
    const branches = new Map(manifest.branches.map((b) => [b.name, b]));
    requireThat(manifest.branches.length === ordered.length && branches.size === ordered.length
      && ordered.every((name) => branches.get(name)?.role === (name === 'deployed-relay' ? name : 'native')), 'template branches do not match the route map');
    manifest.branches = ordered.map((name) => name === 'deployed-relay' ? { ...branches.get(name), argv: relayArgv } : branches.get(name));
    const native = manifest.branches.filter((b) => b.role === 'native' && b.migrates !== false).map((b) => b.name);
    // A declared addition is the candidate's exact addressed guard and runs nowhere on the observed deployment.
    checkAddition(manifest, { candidate: candidateFixture, deployed: [liveConfig, deployedFixture] });
    // Each declared candidate notice or observer is a candidate subscriber that the observed deployment does not run.
    checkNotices(manifest, { candidate: candidateFixture, deployed: [liveConfig, deployedFixture] });
    checkObservers(manifest, { candidate: candidateFixture, deployed: [liveConfig, deployedFixture] });
    checkRetainedWork(manifest, workLists({ deployed: deployedFixture, candidate: candidateFixture, native }));

    const configSha256 = sha(rawConfig);
    requireThat(sha(readFileSync(deployed.config)) === configSha256, 'the deployed configuration changed during capture');
    mkdirSync(join(output, 'fixture', 'config'), { recursive: true, mode: 0o700 });
    for (const entry of ['bin', 'cwd', 'programs.json']) cpSync(join(options.fixture, entry), join(output, 'fixture', entry), { recursive: true });
    for (const [name, bytes] of configs) writeFileSync(join(output, 'fixture', 'config', name), bytes, { mode: 0o600 });
    const fileList = 'deployed-files.sha256';
    writeFileSync(join(output, fileList), packageList);
    writeFileSync(join(output, 'deployed-subscribers.json'), rawConfig, { mode: 0o600 });
    Object.assign(manifest, {
      host: hostname(), version: options.version, settings,
      inventory: { relayedEvents: [event], source: 'observed active Claude settings snapshot; this manifest covers one route' },
      deployed: { version: readJson(join(artifact, 'package.json')).version, relayEntry: join(artifact, 'bin', 'relay.js'),
        packageSha256: sha(packageList), configSha256, config: deployedName, fileList, outerMs },
    });
    validateManifest(manifest, { harness, event });
    const result = join(output, `${slug}-manifest.json`);
    const bytes = `${JSON.stringify({ schema: 1, host: manifest.host, manifests: [manifest] }, null, 2)}\n`;
    writeFileSync(result, bytes, { mode: 0o600 });
    return `${sha(bytes)}  ${result}`;
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}

// ---- agy ----

// hq's rendered agy hooks file holds one group. On each event the deployed relay line runs the deployed
// relay, and hq's bridge line (agy-hook) runs owner commands, split here into one fixture branch each:
// the SessionStart notice delegates and the Stop claim guard migrate into the candidate relay. The bridge's
// SessionStart healing and the Stop harness-state-refresh line stay native (migrates false); healing is a
// branch only when the template retains it, as the frozen composition decides.
const AGY_ROUTES = new Map([
  ['SessionStart', { kind: 'session-start', bridge: {
    delegates: [['lore', 'lore hook profile-notice'], ['mindful', 'mindful notice session-start']], guard: null, retained: 'healing' },
  native: new Map() }],
  ['Stop', { kind: 'turn-end', bridge: { delegates: [], guard: ['claim-guard', 'tasks hook claim-guard'], retained: null },
    native: new Map([['harness-state-refresh', { args: [], branch: 'harness-state-refresh' }]]) }],
]);
// Each derived fixture stands every subscriber in for its role's fixture program, found through the
// runner's own directories; 1000 ms is the workload's subscriber timeout.
const FIXTURE_SEARCH_PATH = ['@WORK@/bin', '@FIXTURE@/bin', '/usr/bin', '/bin'];
const FIXTURE_TIMEOUT_MS = 1000;
const STAND_INS = new Map([['observer', 'relay-fixture-observer'], ['notice', 'relay-fixture-notice'], ['guard', 'relay-fixture-guard']]);
const signature = (list) => list.map(({ name, role, registry, purpose }) => [name, role, registry, purpose]);

// One event of the agy hooks table, in file order: the deployed relay line, the bridge's branches and the
// retained native lines. `declared` names the template's branches, which decide whether healing is one.
function agyComposition(table, event, route, declared) {
  const entries = table[event];
  requireThat(Array.isArray(entries) && entries.length, `the agy hooks file has no ${event} entries`);
  for (const entry of entries) {
    requireThat(entry !== null && typeof entry === 'object' && entry.type === 'command' && typeof entry.command === 'string'
      && (entry.timeout === undefined || (Number.isFinite(entry.timeout) && entry.timeout > 0))
      && Object.keys(entry).every((key) => ['type', 'command', 'timeout'].includes(key)), `${event} entries must be bare commands; another shape requires a new route mapping`);
  }
  const relay = deployedAgyRelayBinding(table, event), bridge = bridgeLine(table, event);
  requireThat(bridge !== null && bridge.event === event && isDeepStrictEqual(bridge.delegates, route.bridge.delegates.map(([, line]) => line))
    && bridge.guard === (route.bridge.guard?.[1] ?? null), `the ${event} bridge line differs from the route map`);
  const ordered = [], seen = new Set();
  for (const entry of entries) {
    if (entry.command === relay.command) ordered.push({ name: 'deployed-relay' });
    else if (entry.command === bridge.command) {
      if (route.bridge.retained && declared.has(route.bridge.retained)) ordered.push({ name: route.bridge.retained, migrates: false });
      for (const [name, line] of route.bridge.delegates) ordered.push({ name, migrates: true, runs: commandWords(line), role: 'notice' });
      if (route.bridge.guard) ordered.push({ name: route.bridge.guard[0], migrates: true, runs: commandWords(route.bridge.guard[1]), role: 'guard' });
    } else {
      const [program, ...args] = commandWords(entry.command);
      const name = basename(program), mapping = route.native.get(name);
      requireThat(mapping && !seen.has(name) && isDeepStrictEqual(args, mapping.args), `${event} native composition differs at ${name}`);
      seen.add(name);
      ordered.push({ name: mapping.branch, migrates: false });
    }
  }
  requireThat(seen.size === route.native.size, `${event} native composition differs from the route map`);
  const { program, runtime, interpreter, searchPath } = bridge;
  return { deployed: { entry: relay.entry, config: relay.config, outerMs: relay.outerMs }, bridge: { program, runtime, interpreter, searchPath }, ordered };
}

// The per-event fixture template: exactly the composition's subscribers that select this event, in the
// file's order, each with its own fields but its role's fixture program and timeout, and the runner's
// placeholder search path. The runner renders it per run; its own bytes are the template hash.
function fixtureTemplate(selected, rawSubscribers) {
  const subscribers = selected.map(({ name, role }) => {
    const sources = rawSubscribers.filter((raw) => raw?.name === name);
    requireThat(sources.length === 1 && STAND_INS.has(role), `composition subscriber ${name} has no fixture program for role ${role}`);
    return { ...sources[0], argv: [STAND_INS.get(role)], timeoutMs: FIXTURE_TIMEOUT_MS };
  });
  return Buffer.from(`${JSON.stringify({ schema: 3, searchPath: FIXTURE_SEARCH_PATH, subscribers }, null, 2)}\n`);
}

// Each migrating bridge branch pairs with the candidate subscriber that runs the same command: the
// delegates are exactly the candidate's notices for the event, and the bridge guard its one guard.
function checkBridgePairs(manifest, ordered, selected) {
  const { event } = manifest;
  for (const role of ['notice', 'guard']) {
    const owners = ordered.filter((branch) => branch.role === role), candidates = selected.filter((s) => s.role === role);
    requireThat(owners.length === candidates.length && owners.every((branch) => candidates.filter((s) => isDeepStrictEqual(s.argv, branch.runs)).length === 1),
      `the ${event} bridge ${role === 'notice' ? 'delegates differ' : 'guard differs'} from the candidate's ${role}s`);
    for (const branch of owners) {
      const subscriber = candidates.find((s) => isDeepStrictEqual(s.argv, branch.runs));
      const paired = manifest.replacementMap.find((entry) => entry.baseline === branch.name)?.candidate;
      requireThat(paired === `candidate:${subscriber.name}`, `${event} branch ${branch.name} is paired with ${paired ?? 'nothing'}, not candidate:${subscriber.name}`);
    }
  }
}

async function freezeAgy(options) {
  const template = readJson(options.template);
  requireThat(template.schema === 1 && Array.isArray(template.manifests) && template.manifests.length === AGY_ROUTES.size, 'expected a schema-1 set with the agy SessionStart and Stop route templates');
  const routeTemplates = readJson(join(HERE, 'agy-route-templates.json')).manifests;
  const manifests = [...AGY_ROUTES.keys()].map((event) => {
    const found = template.manifests.filter((m) => m?.event === event), routeTemplate = routeTemplates.find((m) => m.event === event);
    requireThat(found.length === 1, `expected one agy ${event} route template`);
    const [manifest] = found;
    requireThat(manifest.harness === 'agy' && manifest.mode === 'interactive' && manifest.baselineKind === 'deployed-relay-plus-native'
      && ['parallel', 'serial'].includes(manifest.schedule?.kind) && manifest.fixture === 'fixture' && !Object.hasOwn(manifest, 'candidate'), `unsupported agy ${event} route template`);
    // The decode judged in the live run covers exactly the input the measurement times.
    requireThat(isDeepStrictEqual(manifest.payload, routeTemplate.payload) && isDeepStrictEqual(manifest.padField, routeTemplate.padField),
      `the agy ${event} template's native payload or pad field differs from agy-route-templates.json`);
    return manifest;
  });
  requireThat(new Set(manifests.map((m) => m.schedule.kind)).size === 1, 'the agy events have different schedule kinds; per-event scheduling needs its own task');

  const snapshot = readFileSync(options.snapshot);
  const resolved = settingsRootFile(options['settings-root'], options['settings-path']);
  const { table } = agyGroup(snapshot.toString('utf8'));
  requireThat(isDeepStrictEqual(agyGroup(readFileSync(resolved.file, 'utf8')).table, table), 'the live agy hooks table differs from the snapshot');
  const settings = { repository: 'hq-local', ...settingsRootCommit(resolved), path: resolved.path, liveSha256: sha(snapshot) };

  // The admission key is the complete subscriber file hq renders, byte for byte.
  const compositionBytes = readFileSync(options.composition), configDigest = sha(compositionBytes);
  const composition = validateSubscribers(JSON.parse(compositionBytes.toString('utf8')));
  const rawSubscribers = JSON.parse(compositionBytes.toString('utf8')).subscribers;

  const routes = manifests.map((manifest) => {
    const route = AGY_ROUTES.get(manifest.event), declared = new Set((manifest.branches ?? []).map((b) => b?.name));
    return { manifest, route, ...agyComposition(table, manifest.event, route, declared) };
  });
  const shared = routes[0].deployed;
  requireThat(routes.every(({ deployed }) => deployed.entry === shared.entry && deployed.config === shared.config), 'the agy relay lines name different deployed relays or configs');
  const rawConfig = readFileSync(shared.config);

  const output = resolve(options.output), artifact = join(output, 'deployed-relay');
  mkdirSync(output, { mode: 0o700 });
  try {
    const packageList = capturePackage(dirname(dirname(shared.entry)), artifact);
    const deployedSide = await deployedValidators(artifact);
    const liveConfig = deployedSide.validate(JSON.parse(rawConfig));
    const configs = new Map();
    const supplied = (name) => {
      requireThat(typeof name === 'string' && /^[\w.-]+\.json$/.test(name) && !/^candidate-(sessionstart|stop)\.json$/.test(name), 'fixture config needs a JSON basename');
      if (!configs.has(name)) configs.set(name, readFileSync(join(dirname(options.template), name)));
      return configs.get(name);
    };
    for (const { manifest, route, deployed, bridge, ordered } of routes) {
      const { event } = manifest, slug = event.toLowerCase(), deployedName = `deployed-${slug}.json`, candidateName = `candidate-${slug}.json`;
      const selection = { kind: route.kind, nativeEvent: event, harness: 'agy' };
      const selected = matchSubscribers(composition, selection);
      const fixtureBytes = fixtureTemplate(selected, rawSubscribers);
      configs.set(candidateName, fixtureBytes);
      const candidateFixture = validateSubscribers(rendered(fixtureBytes));
      // The fixture is checked against the frozen composition: the same subscribers, in its order, all selected.
      requireThat(isDeepStrictEqual(signature(matchSubscribers(candidateFixture, selection)), signature(selected))
        && candidateFixture.subscribers.length === selected.length, `the ${event} fixture differs from the composition's ${event} subscribers`);
      const deployedFixture = deployedSide.validate(rendered(supplied(deployedName)));
      requireThat(deployedSide.validate(rendered(supplied(manifest.noSubscriber?.deployed))).subscribers.length === 0
        && validateSubscribers(rendered(supplied(manifest.noSubscriber?.candidate))).subscribers.length === 0 && !manifest.noSubscriber.speculative, 'no-subscriber configs must be empty');
      requireThat(isDeepStrictEqual(signature(deployedSide.match(liveConfig, selection)), signature(deployedFixture.subscribers)), `${event} deployed subscriber composition differs from the fixture`);
      requireThat(deployedSide.match(deployedFixture, selection).length === deployedFixture.subscribers.length, `fixture subscribers must all select ${event}`);

      const branches = new Map((manifest.branches ?? []).map((b) => [b?.name, b]));
      requireThat(manifest.branches.length === ordered.length && branches.size === ordered.length
        && ordered.every(({ name, migrates }) => name === 'deployed-relay' ? branches.get(name)?.role === name
          : branches.get(name)?.role === 'native' && (branches.get(name).migrates === false) === !migrates), `the ${event} template branches do not match the route map`);
      for (const { name, migrates } of ordered) {
        requireThat(migrates !== false || !composition.subscribers.some((s) => s.name === name), `the composition runs ${name} as a subscriber, but the ${event} route retains it natively`);
      }
      const relayArgv = ['/bin/sh', '-c', '"$@"', 'relay', '@NODE@', '@DEPLOYED@', 'hook', '--harness', 'agy',
        '--outer-ms', String(deployed.outerMs), '--subscribers', `@CONFIG@/${deployedName}`, event];
      manifest.branches = ordered.map(({ name }) => name === 'deployed-relay' ? { ...branches.get(name), argv: relayArgv } : branches.get(name));
      const native = manifest.branches.filter((b) => b.role === 'native' && b.migrates !== false).map((b) => b.name);
      checkNotices(manifest, { candidate: candidateFixture, deployed: [liveConfig, deployedFixture] });
      checkObservers(manifest, { candidate: candidateFixture, deployed: [liveConfig, deployedFixture] });
      checkRetainedWork(manifest, workLists({ deployed: deployedFixture, candidate: candidateFixture, native }));
      checkBridgePairs(manifest, ordered, selected);
      manifest.candidate = { config: candidateName, configSha256: sha(fixtureBytes), sourceConfigSha256: configDigest };
      manifest.bridge = bridge;
      Object.assign(deployed, { name: deployedName });
    }

    const configSha256 = sha(rawConfig);
    requireThat(sha(readFileSync(shared.config)) === configSha256, 'the deployed configuration changed during capture');
    mkdirSync(join(output, 'fixture', 'config'), { recursive: true, mode: 0o700 });
    for (const entry of ['bin', 'cwd', 'programs.json']) cpSync(join(options.fixture, entry), join(output, 'fixture', entry), { recursive: true });
    for (const [name, bytes] of configs) writeFileSync(join(output, 'fixture', 'config', name), bytes, { mode: 0o600 });
    const fileList = 'deployed-files.sha256';
    writeFileSync(join(output, fileList), packageList);
    writeFileSync(join(output, 'deployed-subscribers.json'), rawConfig, { mode: 0o600 });
    writeFileSync(join(output, 'composition.json'), compositionBytes, { mode: 0o600 });
    writeFileSync(join(output, 'settings-snapshot.json'), snapshot, { mode: 0o600 });
    const host = hostname(), version = readJson(join(artifact, 'package.json')).version;
    const frozen = routes.map(({ manifest, deployed }) => {
      Object.assign(manifest, { host, version: options.version, settings,
        inventory: { relayedEvents: [manifest.event], source: 'observed hq agy hooks file snapshot; this manifest covers one route' },
        deployed: { version, relayEntry: join(artifact, 'bin', 'relay.js'), packageSha256: sha(packageList), configSha256, config: deployed.name, fileList, outerMs: deployed.outerMs } });
      return validateManifest(manifest, { harness: 'agy', event: manifest.event });
    });
    const result = join(output, 'agy-manifest.json');
    const bytes = `${JSON.stringify({ schema: 1, host, composition: { file: 'composition.json', configDigest }, manifests: frozen }, null, 2)}\n`;
    writeFileSync(result, bytes, { mode: 0o600 });
    return `${sha(bytes)}  ${result}`;
  } catch (error) {
    rmSync(output, { recursive: true, force: true });
    throw error;
  }
}

// ---- command line ----

const common = ['snapshot', 'template', 'version', 'fixture', 'output'];
const identityOptions = ['settings-identity', 'settings-source'];
const agyOptions = ['settings-root', 'settings-path', 'composition'];
const usage = {
  'claude-code': 'usage: node freeze.mjs --snapshot FILE --template FILE --hq CHECKOUT --version VERSION --fixture DIR --output NEW_DIR (--settings-identity FILE | --settings-source FILE)',
  agy: 'usage: node freeze.mjs --harness agy --snapshot FILE --template FILE --settings-root REPO --settings-path PATH --composition FILE --version VERSION --fixture DIR --output NEW_DIR',
};
try {
  const { values } = parseArgs({ options: Object.fromEntries(['harness', 'hq', ...common, ...identityOptions, ...agyOptions].map((key) => [key, { type: 'string' }])) });
  const chosen = values.harness ?? 'claude-code';
  requireThat(Object.hasOwn(usage, chosen), usage['claude-code']);
  const given = (keys) => keys.filter((key) => values[key]);
  const ok = chosen === 'agy'
    ? given([...common, ...agyOptions]).length === common.length + agyOptions.length && given(['hq', ...identityOptions]).length === 0
    : given([...common, 'hq']).length === common.length + 1 && given(identityOptions).length === 1 && given(agyOptions).length === 0;
  requireThat(ok, usage[chosen]);
  process.umask(0o077);
  console.log(await (chosen === 'agy' ? freezeAgy(values) : freeze(values)));
} catch (error) {
  console.error(`freeze: ${error.message}`);
  process.exitCode = 1;
}
