// @ts-check
// Route qualification runner (plan revision 3, "Final route qualification"). Local synthetic
// processes only: no model, harness session or network request.
//
//   node run.mjs --prepare --output DIR
//       write the qualification fixture programs once and print their digests
//   node run.mjs --candidate DIR --baseline-manifest FILE --workload FILE --output DIR (--pilot|--measure) [--route HARNESS:EVENT[@CASE]]...
//       run every condition of the frozen table for each selected route of a host's manifest set
//
// --pilot runs one case of every condition, to validate cleanup and results before a measurement;
// --measure runs the frozen counts. Each route runs in its own process with the table's 10-minute
// wall bound, named for the harness in /proc comm so every hook has a verified fake harness
// ancestor (checked before timing), and writes its own result file: a rerun skips a route whose result for the same
// candidate commit, manifest and mode is already written. One runtime's results never qualify a
// route on their own; judge.mjs combines a host's Node 22 and development-runtime results (one host
// per platform). --route selects routes, never their workload.
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cpus, tmpdir } from 'node:os';
import { isEntry } from './entry.mjs';
import { statistics } from './statistics.mjs';
import { validateManifest, checkAddition, checkDeployedBranch, checkNotices, checkObservers, checkRetainedWork, declaredCandidateBranches, eventRelayed, presentsInDispatch, runBaseline, workLists } from './baseline.mjs';
import { classifySingleRuntime, failureDiagnostic, judge } from './judge.mjs';
import { checkPreflightLoad, readLoadSnapshot, requireContention, resolvePreflightLimit, summarizeLoad } from './contention.mjs';
import { packageFiles } from './deployment.mjs';
import { CANDIDATE_HOOK_PATH, renderTemplate, selectPrograms } from './candidate-config.mjs';
import { routeOf } from './hook-settings.mjs';
import { openNoticeService } from './notice-service.mjs';
import { ADDRESSED_MARKER, FIXTURE_WORK_SHA256, digestOf, fixturePrograms, programText } from './fixture-programs.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS_COMMANDS = /** @type {Record<string, string>} */ ({ 'claude-code': 'claude', codex: 'codex', agy: 'agy' });
/** @param {string} path */
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
/** @type {(message: string) => never} */
const refuse = (message) => { throw Object.assign(new Error(message), { code: 'QUALIFICATION_INPUT' }); };
/** @param {string} value */
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

// ---- fake harness ancestor ----

/** Names this process for its harness in /proc comm, so hooks it launches find it as their session
 * ancestor. Written after startup, since Node 24 and later rename the main thread then (for example
 * node-MainThread). The command line stays the runner's own, so command-line views (ps -f, pgrep -f,
 * host-load) show the runner; comm-based listings show the harness name, which hooks need. @param {string} harness */
export function becomeHarness(harness) {
  writeFileSync('/proc/self/comm', HARNESS_COMMANDS[harness] ?? refuse(`${harness} has no harness command to stand in for`));
}

/** The session pid a hook launched from this process the way the runner launches hooks (under
 * /bin/sh) resolves with the candidate's own adapter. @param {{candidate: string, harness: string, node?: string}} options
 * @returns {number|null} */
export function hookSessionPid({ candidate, harness, node = process.execPath }) {
  const adapters = pathToFileURL(join(candidate, 'src/adapters/index.js')).href;
  const script = `const { adapterFor } = await import(${JSON.stringify(adapters)}); process.stdout.write(JSON.stringify(adapterFor(${JSON.stringify(harness)}).resolveSessionPid() ?? null));`;
  const probe = spawnSync('/bin/sh', ['-c', `${shellQuote(node)} --input-type=module -e ${shellQuote(script)}`], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' }, timeout: 10000 });
  if (probe.status !== 0) refuse(`the session ancestry probe failed: ${probe.stderr.trim() || probe.error?.message || `exit ${probe.status ?? probe.signal}`}`);
  return JSON.parse(probe.stdout);
}

/** Refuses a route whose hooks would not resolve this process as their session: without it every
 * candidate condition carries a missing-handle diagnostic, and under a real harness session the
 * hooks would borrow that outer session silently. @param {number|null} resolved @param {number} [pid] */
export function assertHarnessAncestor(resolved, pid = process.pid) {
  if (resolved !== pid) refuse(`hooks would resolve session ${resolved ?? 'none'}, not this route's fake harness process ${pid}`);
}

// ---- fixture ----

// Notes every child_process.spawn a hook makes in $RELAY_SPAWN_LOG (start probes only).
const SPAWN_RECORDER = `const cp = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const spawn = cp.spawn;
cp.spawn = function (command, args, options) {
  const child = spawn.call(this, command, args, options);
  if (process.env.RELAY_SPAWN_LOG) appendFileSync(process.env.RELAY_SPAWN_LOG, [command, ...(args ?? [])].join(' ') + '\\n');
  return child;
};
syncBuiltinESMExports();
`;

/** @param {string} out @param {any} workload */
function prepare(out, workload) {
  const fixture = join(out, 'fixture'), bin = join(fixture, 'bin');
  mkdirSync(bin, { recursive: true }); mkdirSync(join(fixture, 'config'), { recursive: true, mode: 0o700 }); mkdirSync(join(fixture, 'cwd'), { recursive: true });
  /** @type {Record<string, {sha256: string, work: string, reply: string}>} */
  const programs = {};
  for (const [name, program] of Object.entries(fixturePrograms(workload.qualification.contextChars))) {
    writeFileSync(join(bin, name), programText(program), { mode: 0o755 });
    programs[name] = { sha256: sha(join(bin, name)), work: digestOf(program.work), reply: digestOf(program.reply) };
  }
  writeFileSync(join(fixture, 'programs.json'), `${JSON.stringify(programs, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ fixture, programs }, null, 2)}\n`);
}

// ---- inputs ----

/** Build the native payload this runner times, including its working directory and frozen padding.
 * The decoder replay imports this same function so support evidence cannot drift from the measurement.
 * @param {any} manifest @param {{fixture: string, payloadBytes: number}} options */
export function buildTimedInput(manifest, { fixture, payloadBytes }) {
  const cwd = typeof manifest.payload.cwd === 'string' ? manifest.payload.cwd : join(fixture, 'cwd');
  const payload = structuredClone(manifest.payload);
  // agy carries its working directory as workspacePaths[0], which relay's adapter decodes as the
  // subscribers' cwd; the template's placeholder is replaced by this run's directory, as cwd is above.
  if (manifest.harness === 'agy' && Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0) payload.workspacePaths[0] = cwd;
  const base = { cwd, ...payload }, path = manifest.padField ?? [];
  if (!path.length) return { cwd, input: JSON.stringify(base), padField: path, paddedBytes: 0 };
  const parent = path.slice(0, -1).reduce((/** @type {any} */ object, /** @type {string|number} */ key) => object[key], base), field = path.at(-1);
  parent[field] = '';
  parent[field] = 'x'.repeat(Math.max(0, payloadBytes - Buffer.byteLength(JSON.stringify(base))));
  return { cwd, input: JSON.stringify(base), padField: path, paddedBytes: Buffer.byteLength(parent[field]) };
}

// ---- failure conditions ----

/** agy Stop fails open on relay's own failure, and its failure conditions replace the guard by role.
 * @param {string} harness @param {string} event */
const agyStop = (harness, event) => harness === 'agy' && event.split(':', 1)[0] === 'Stop';

/**
 * The index of the candidate subscriber the missing-command and timeout conditions replace. On agy
 * Stop it is the one subscriber with role guard, wherever it sits; a config with none or several is
 * refused. Every other route replaces its first subscriber.
 * @param {{harness: string, event: string, subscribers: any[]}} route @returns {number}
 */
export function failureTarget({ harness, event, subscribers }) {
  if (!agyStop(harness, event)) return 0;
  const guards = subscribers.flatMap((s, index) => s?.role === 'guard' ? [{ name: s.name, index }] : []);
  if (guards.length !== 1) refuse(`agy Stop: the failure conditions replace the one subscriber with role guard; the candidate config has ${guards.length ? `${guards.length} (${guards.map((g) => g.name).join(', ')})` : 'none'}`);
  return guards[0].index;
}

/** The reply a failure condition must produce: relay's fail-open reply on agy Stop, a refusal for a
 * guard on a refusal-capable event, and otherwise the event's plain reply.
 * @param {{harness: string, event: string, role: string, refusable: boolean}} options @returns {'fail-open'|'refusal'|'allow'} */
export function failureExpectation({ harness, event, role, refusable }) {
  if (agyStop(harness, event)) return 'fail-open';
  return role === 'guard' && refusable ? 'refusal' : 'allow';
}

/** @param {string} text */
const keysOf = (text) => { try { return JSON.stringify(Object.keys(JSON.parse(text)).sort()); } catch { return null; } };

/**
 * What a failure condition's reply did. On agy Stop: a continue reply is a refusal, and empty stdout
 * with exit 0 is the fail-open reply only with a diagnostic on stderr. Elsewhere: refused (the native
 * refusal's shape and exit), allowed, or anything else.
 * @param {{adapter: any, harness: string, event: string, stdout: string, stderr: string, exit: number|null}} reply
 * @returns {'refusal'|'fail-open'|'allow'|'other'}
 */
export function failureReplyKind({ adapter, harness, event, stdout, stderr, exit }) {
  const nativeEvent = event.split(':', 1)[0];
  const allowReply = adapter.encodeReply(nativeEvent, { decision: 'allow' });
  const denyReply = adapter.replies[nativeEvent]?.refuse === true ? adapter.encodeReply(nativeEvent, { decision: 'deny', reason: 'relay refused' }) : null;
  if (agyStop(harness, event)) {
    if (denyReply && exit === denyReply.exitCode && keysOf(stdout) === keysOf(denyReply.stdout) && JSON.parse(stdout).decision === 'continue') return 'refusal';
    if (stdout === '' && exit === 0) return stderr.trim() === '' ? 'allow' : 'fail-open';
    return 'other';
  }
  if (denyReply && exit === denyReply.exitCode && (denyReply.stdout === '' ? exit !== allowReply.exitCode : keysOf(stdout) === keysOf(denyReply.stdout) && stdout !== allowReply.stdout && /deny|block/.test(stdout))) return 'refusal';
  return exit === allowReply.exitCode ? 'allow' : 'other';
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  /** @type {Record<string, any>} */
  const options = { route: [] };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (['--pilot', '--measure', '--prepare', '--require-idle', '--allow-contested'].includes(key)) options[key.slice(2)] = true;
    else if (key === '--route' && i + 1 < argv.length) options.route.push(argv[++i]);
    else if (key === '--max-load-per-core' && i + 1 < argv.length) {
      const raw = argv[++i];
      const value = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(value) || value <= 0) refuse(`--max-load-per-core must be a positive finite number, got ${JSON.stringify(raw)}`);
      options.maxLoadPerCore = value;
    } else if (['--candidate', '--baseline-manifest', '--workload', '--output', '--one', '--state-link'].includes(key) && i + 1 < argv.length) options[key.slice(2)] = argv[++i];
    else refuse(`unknown or incomplete option ${key}`);
  }
  if (options['require-idle'] && options.maxLoadPerCore !== undefined) refuse('--require-idle and --max-load-per-core are mutually exclusive');
  return options;
}

/**
 * Whether an existing route result file should be skipped, run fresh, or re-measured.
 * Matching measure results are re-measured iff inconclusive on their own; passed routes and
 * genuine idle misses / hard failures are kept.
 * @param {{ prior: any, commit: string, manifestSetSha256: string, mode: 'pilot'|'measure', workload: any }} options
 * @returns {'run'|'skip'|'remeasure'}
 */
export function priorRouteAction({ prior, commit, manifestSetSha256, mode, workload }) {
  if (!(prior && prior.candidate?.commit === commit && prior.manifestSetSha256 === manifestSetSha256 && prior.mode === mode)) return 'run';
  if (mode === 'pilot') return 'skip';
  return classifySingleRuntime(prior, workload) === 'inconclusive' ? 'remeasure' : 'skip';
}

/** A host's manifest set: one frozen manifest per route, sharing the host. @param {string} file */
function manifestsOf(file) {
  const value = JSON.parse(readFileSync(file, 'utf8'));
  const manifests = value?.manifests ?? [value];
  if (!Array.isArray(manifests) || !manifests.length) refuse('the manifest set names no routes');
  for (const m of manifests) {
    validateManifest(m, { harness: m?.harness, event: m?.event });
    if (!HARNESS_COMMANDS[m.harness]) refuse(`${m.harness} has no harness command to stand in for`);
    if (!Array.isArray(m.inventory?.relayedEvents)) refuse(`${m.harness} ${m.event}: the manifest needs inventory.relayedEvents from the deployed settings`);
    const isRelayed = eventRelayed(m.inventory, m.event, m.case);
    if (isRelayed !== (m.baselineKind === 'deployed-relay-plus-native')) refuse(`${routeKey(m)}: the deployment ${isRelayed ? 'relays' : 'does not relay'} ${m.event}${m.case ? ` case ${m.case}` : ''} but the baseline is ${m.baselineKind}`);
    if (typeof m.fixture !== 'string' || typeof m.candidate.config !== 'string' || m.payload === null || typeof m.payload !== 'object') refuse(`${m.harness} ${m.event}: the manifest needs fixture, candidate.config and payload`);
    if (m.baselineKind === 'deployed-relay-plus-native' && typeof m.deployed.config !== 'string') refuse(`${m.harness} ${m.event}: a deployed baseline needs deployed.config`);
    checkDeployedBranch(m);
    if (m.case !== undefined) {
      const { field } = routeOf(m.event, m.harness);
      if (field === null || m.payload[field] !== m.case) refuse(`${routeKey(m)}: the payload is not of the manifest's matcher case`);
    }
  }
  const keys = manifests.map(routeKey), repeated = keys.find((key, index) => keys.indexOf(key) !== index);
  if (repeated !== undefined) refuse(`the manifest set names ${repeated} twice`);
  return manifests;
}
/** One route, or one matcher case of a route whose other cases another manifest times. @param {any} m */
const routeKey = (m) => `${m.harness}:${m.event}${m.case === undefined ? '' : `@${m.case}`}`;
/** @param {any} m */
const routeDir = (m) => routeKey(m).replace(':', '-').replace(/[^A-Za-z0-9_-]/g, '_');

/**
 * The deployed package, checked file by file against its frozen `sha256  path` list (package.json,
 * bin/ and src/): the list's own digest when every file matches and none is missing or extra, or
 * the word "mismatch" with the differing paths. The list's line order is whatever froze it.
 * @param {any} manifest @param {string} setDir @returns {string}
 */
function deployedDigestOf(manifest, setDir) {
  const list = resolve(setDir, manifest.deployed.fileList ?? refuse(`${manifest.harness} ${manifest.event}: a deployed baseline needs deployed.fileList`));
  if (sha(list) !== manifest.deployed.packageSha256) return 'mismatch: the frozen file list changed';
  const root = dirname(dirname(manifest.deployed.relayEntry));
  let present;
  try { present = new Set(packageFiles(root)); }
  catch (error) { return `mismatch: the deployed package cannot be read: ${error instanceof Error ? error.message : error}`; }
  const frozen = new Map(readFileSync(list, 'utf8').split('\n').filter(Boolean).map((line) => { const [digest, ...path] = line.split('  '); return [path.join('  '), digest]; }));
  const differing = [...new Set([...present, ...frozen.keys()])].filter((path) => !present.has(path) || !frozen.has(path) || sha(join(root, path)) !== frozen.get(path));
  return differing.length ? `mismatch: ${differing.slice(0, 5).join(', ')}` : manifest.deployed.packageSha256;
}

/** git in a clean environment, so an inherited GIT_DIR cannot redirect it. @param {string} dir @param {string[]} args */
const git = (dir, args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/', GIT_CONFIG_NOSYSTEM: '1' } }).trim();

// ---- one route ----

/** @param {Record<string, any>} options @param {{ readLoad?: () => string, cpuCount?: () => number }} [deps] */
async function runRoute(options, { readLoad = readLoadSnapshot, cpuCount = () => cpus().length } = {}) {
  const workloadFile = resolve(String(options.workload)), workload = JSON.parse(readFileSync(workloadFile, 'utf8')), q = workload.qualification;
  const contention = requireContention(workload);
  const pilot = options.pilot === true;
  const cpuTotal = cpuCount();
  if (!pilot) {
    const preflight = checkPreflightLoad({
      loadText: readLoad(),
      cpus: cpuTotal,
      contention,
      requireIdle: options['require-idle'] === true,
      maxLoadPerCore: options.maxLoadPerCore,
      allowContested: options['allow-contested'] === true,
    });
    if (!preflight.ok) {
      process.stderr.write(`${preflight.message}\n`);
      return 75;
    }
  }
  const setFile = resolve(String(options['baseline-manifest'])), setDir = dirname(setFile);
  const manifest = manifestsOf(setFile).find((m) => routeKey(m) === options.one) ?? refuse(`no manifest for ${options.one}`);
  const candidate = resolve(String(options.candidate)), out = resolve(String(options.output));
  const fixture = resolve(setDir, manifest.fixture), fixtureBin = join(fixture, 'bin'), fixtureConfig = join(fixture, 'config');
  const node = process.execPath, runtime = process.version, harness = manifest.harness, event = manifest.event, nativeEvent = event.split(':', 1)[0];
  becomeHarness(harness);
  const harnessAncestor = { pid: process.pid, resolved: hookSessionPid({ candidate, harness, node }) };
  assertHarnessAncestor(harnessAncestor.resolved, harnessAncestor.pid);
  const { adapterFor } = await import(pathToFileURL(join(candidate, 'src/adapters/index.js')).href);
  const adapter = adapterFor(harness);
  const outerMs = Math.min(q.outerMs, adapter.outerTimeouts.max?.[nativeEvent] ?? q.outerMs);
  const candidateTemplate = join(fixtureConfig, manifest.candidate.config);
  if (sha(candidateTemplate) !== manifest.candidate.configSha256) refuse(`${options.one}: the candidate config changed since the manifest was frozen`);
  const relayed = manifest.baselineKind === 'deployed-relay-plus-native';
  const deployedTemplate = relayed ? join(fixtureConfig, manifest.deployed.config) : null;
  const deployedDigest = relayed ? deployedDigestOf(manifest, setDir) : null;
  const work = join(out, routeDir(manifest), `${runtime}${pilot ? '-pilot' : ''}`);
  rmSync(work, { recursive: true, force: true });
  const home = join(work, 'home'), notes = join(work, 'notes'), workBin = join(work, 'bin'), workConfig = join(work, 'config');
  for (const dir of [home, notes, workBin]) mkdirSync(dir, { recursive: true });
  mkdirSync(workConfig, { recursive: true, mode: 0o700 });
  let counter = 0;
  // Where dispatch presents a notice itself, every timed candidate call gets a real service in its state directory
  // and one fresh notice. A socket path is short by rule, so these routes name their state through a short link.
  const presents = presentsInDispatch(manifest), states = join(work, 'state');
  // The parent runner makes and removes the link's directory, so a route killed at its bound leaves none.
  const stateRoot = presents ? join(options['state-link'], 's') : states;
  if (presents) { mkdirSync(states, { recursive: true, mode: 0o700 }); symlinkSync(states, stateRoot); }
  const stateDir = (/** @type {string} */ name) => { const dir = join(stateRoot, name); mkdirSync(dir, { recursive: true, mode: 0o700 }); return dir; };
  const env = (/** @type {string} */ state) => { const n = ++counter; return { PATH: `${workBin}:${fixtureBin}:/usr/bin:/bin`, HOME: home, RELAY_STATE_DIR: state,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_STATE_HOME: join(home, '.local/state'), RELAY_PILOT_PPID_FILE: join(notes, `${n}.ppid`), RELAY_QUAL_GRANDCHILD_FILE: join(notes, `${n}.grandchild`) }; };
  // The branches that run the candidate relay. They alone are launched without the fixture on PATH:
  // the candidate finds its subscribers through its config or not at all.
  const candidateBranches = ['candidate-relay', 'candidate-empty', 'candidate-speculative', 'candidate-start-probe', 'speculative-start-probe'];
  const lines = (/** @type {string} */ file) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  // A deployed relay that reads schema 3 finds its programs through its config's search path, so it runs a copy
  // rendered for this host, as the candidate does; one that reads schema 2 finds them on the fixture's PATH.
  const deployedSearches = deployedTemplate !== null && JSON.parse(readFileSync(deployedTemplate, 'utf8')).schema === 3;
  const vars = { '@NODE@': node, '@FIXTURE@': fixture, '@DEPLOYED@': relayed ? manifest.deployed.relayEntry : '', '@CONFIG@': deployedSearches ? workConfig : fixtureConfig, '@CANDIDATE@': candidate };
  const substitute = (/** @type {string} */ value) => Object.entries(vars).reduce((s, [k, v]) => s.replaceAll(k, v), value);
  const baselineBranches = manifest.branches.map((/** @type {any} */ b) => ({ ...b, argv: b.argv.map(substitute) }));
  const retainedBranches = baselineBranches.filter((/** @type {any} */ b) => b.role === 'native' && b.migrates === false);
  const directRetained = manifest.branches.filter((/** @type {any} */ b) => b.role === 'native' && b.migrates === false && b.argv[0] === '@FIXTURE@/bin/relay-fixture-native').map((/** @type {any} */ b) => b.name);
  const candidateNativeBranches = declaredCandidateBranches(manifest).map((/** @type {any} */ b) => ({ ...b, argv: b.argv.map(substitute) }));
  const retainedFile = (/** @type {NodeJS.ProcessEnv} */ e, /** @type {string} */ name) => `${e.RELAY_PILOT_PPID_FILE}.retained-${name}`;
  const withCandidate = (/** @type {NodeJS.ProcessEnv} */ e) => ({ env: e, branchEnv: {
    ...Object.fromEntries(candidateBranches.map((name) => [name, { ...e, PATH: CANDIDATE_HOOK_PATH }])),
    ...Object.fromEntries(retainedBranches.map((/** @type {any} */ b) => [b.name, { ...e, RELAY_PILOT_PPID_FILE: retainedFile(e, b.name) }])),
  } });
  const hook = (/** @type {string} */ entry, /** @type {string} */ config, /** @type {number} */ outer, /** @type {string} */ preload = '') =>
    `${shellQuote(node)}${preload ? ` --require ${shellQuote(preload)}` : ''} ${shellQuote(entry)} hook --harness ${harness} --outer-ms ${outer} --subscribers ${shellQuote(config)} ${event}`;
  // Start probes (never timed samples) preload a recorder that notes each process the hook spawns.
  const recorder = join(workBin, 'spawn-recorder.cjs');
  writeFileSync(recorder, SPAWN_RECORDER);
  /** Whether a hook run spawned the dispatch supervisor, observed in a fresh runtime directory. @param {string} config @param {string} name */
  const supervisorStarted = async (config, name) => {
    const log = join(notes, `${name}.spawns`), state = stateDir(name);
    const e = { ...env(state), RELAY_SPAWN_LOG: log };
    const r = await runBaseline(single(name, hook(join(candidate, 'bin/relay.js'), config, outerMs, recorder)), { event, input: payload, ...withCandidate(e), cwd, capture: true });
    return { ok: r.statuses.every((x) => x === 'exited 0') && r.survivors.length === 0, statuses: r.statuses, started: lines(log).some((line) => line.includes('supervisor-process.js')) };
  };
  // The compositions the runner launches are run plans, not accounting: declared additions, notices,
  // observers and new native branches are checked against the frozen manifest, never re-declared on a plan.
  const { candidateOnly: _addition, candidateNotices: _notices, candidateObservers: _observers, candidateBranches: _addedBranches, ...planBase } = manifest;
  const runPlan = { ...planBase, baselineKind: 'native-only', deployed: null,
    replacementMap: [{ invocation: 'plan', baseline: 'plan', candidate: 'candidate:plan' }] };
  /** A composition of the candidate relay with retained and candidate-only native branches. @param {string} config */
  const candidateOf = (config) => ({ ...runPlan,
    branches: [{ name: 'candidate-relay', role: 'native', argv: ['/bin/sh', '-c', hook(join(candidate, 'bin/relay.js'), config, outerMs)] },
      ...retainedBranches, ...candidateNativeBranches] });
  const single = (/** @type {string} */ name, /** @type {string} */ command) => ({ ...runPlan, branches: [{ name, role: 'native', argv: ['/bin/sh', '-c', command] }] });
  const baselineEvent = { ...manifest, branches: baselineBranches };
  // Work each side runs, from the configurations themselves, and the fixture body each invocation runs.
  const configOf = (/** @type {string} */ file) => JSON.parse(readFileSync(file, 'utf8'));
  /** One relay's own subscriber loader and program resolver. @param {string} root */
  const readerOf = async (root) => {
    const [{ loadSubscribers }, { resolveExecutable }] = await Promise.all(['src/index.js', 'src/executable.js'].map((file) => import(pathToFileURL(join(root, file)).href)));
    return { loadSubscribers, resolveExecutable };
  };
  const candidateReader = await readerOf(candidate);
  /** This host's copy of a frozen template, which the relay that runs it must accept. @param {string} template @param {string} name @param {{loadSubscribers: Function}} reader */
  const measured = async (template, name = `measured-${basename(template)}`, reader = candidateReader) => {
    const file = join(workConfig, name);
    writeFileSync(file, renderTemplate(readFileSync(template, 'utf8'), { work, fixture }), { mode: 0o600 });
    // Relays through 0.14.0 also ask their caller for the directory; later ones find it from the file.
    await reader.loadSubscribers({ subscribersPath: file, configDir: workConfig });
    return file;
  };
  const candidateConfig = await measured(candidateTemplate);
  const emptyCandidate = await measured(join(fixtureConfig, manifest.noSubscriber?.candidate ?? 'candidate-empty.json'));
  const speculative = manifest.noSubscriber?.speculative ? await measured(join(fixtureConfig, manifest.noSubscriber.speculative)) : null;
  const deployedReader = deployedSearches ? await readerOf(dirname(dirname(manifest.deployed.relayEntry))) : null;
  // The baseline branch names this copy through @CONFIG@, so it keeps the template's name.
  const deployedConfig = deployedTemplate !== null && deployedReader !== null ? await measured(deployedTemplate, manifest.deployed.config, deployedReader) : deployedTemplate;
  const emptyDeployedTemplate = relayed ? join(fixtureConfig, manifest.noSubscriber?.deployed ?? 'deployed-empty.json') : null;
  const emptyDeployed = emptyDeployedTemplate !== null && deployedReader !== null ? await measured(emptyDeployedTemplate, undefined, deployedReader) : emptyDeployedTemplate;
  const deployedSubscribers = deployedConfig ? configOf(deployedConfig) : null, candidateSubscribers = configOf(candidateConfig);
  const migrating = baselineBranches.filter((/** @type {any} */ b) => b.role === 'native' && b.migrates !== false);
  const lists = workLists({ deployed: deployedSubscribers, candidate: candidateSubscribers, native: migrating.map((/** @type {any} */ b) => b.name) });
  const addition = checkAddition(manifest, { candidate: candidateSubscribers, deployed: deployedSubscribers ? [deployedSubscribers] : [] });
  const notices = checkNotices(manifest, { candidate: candidateSubscribers, deployed: deployedSubscribers ? [deployedSubscribers] : [] });
  const observers = checkObservers(manifest, { candidate: candidateSubscribers, deployed: deployedSubscribers ? [deployedSubscribers] : [] });
  checkRetainedWork(manifest, lists);
  // Each baseline invocation is identified by the work its fixture program does; a program that is
  // not the prepared one, or changed since, identifies nothing.
  const programs = JSON.parse(readFileSync(join(fixture, 'programs.json'), 'utf8'));
  const programOf = (/** @type {string} */ argv0) => { const path = isAbsolute(argv0) ? argv0 : join(fixtureBin, argv0), known = programs[path.split('/').at(-1) ?? ''];
    return known && existsSync(path) && sha(path) === known.sha256 ? known.work : null; };
  for (const branch of candidateNativeBranches) {
    if (programOf(branch.fixture) !== FIXTURE_WORK_SHA256) refuse(`${options.one}: candidate native branch ${branch.name} fixture ${branch.fixture} does not run the standard fixture work`);
  }
  // The failure conditions' configs: the candidate's with its target subscriber's program replaced
  // (the first subscriber, or on agy Stop the guard, which the addressed-guard refusal then spares).
  const targetIndex = failureTarget({ harness, event, subscribers: candidateSubscribers.subscribers });
  const target = candidateSubscribers.subscribers[targetIndex];
  if (!target) refuse(`${options.one}: the candidate config has no subscriber for the failure conditions`);
  if (!agyStop(harness, event) && target.name === addition) refuse(`${options.one}: the failure probes would replace the addressed guard ${addition}; they replace a retained subscriber`);
  if (manifest.replacementMap.length > 0 && (notices.includes(target.name) || observers.includes(target.name))) {
    refuse(`${options.one}: the failure probes would replace the candidate ${notices.includes(target.name) ? 'notice' : 'observer'} ${target.name}; they replace a retained subscriber`);
  }
  const derived = (/** @type {string} */ name, /** @type {any} */ change) => {
    const value = structuredClone(candidateSubscribers);
    value.subscribers[targetIndex] = { ...value.subscribers[targetIndex], ...change };
    const file = join(workConfig, name); writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 }); return file;
  };
  const missingConfig = derived('missing.json', { argv: ['relay-qualification-missing', ...target.argv.slice(1)] });
  const hangConfig = derived('timeout.json', { argv: ['relay-fixture-hang'], timeoutMs: q.timeoutMs });
  writeFileSync(join(workBin, 'relay-fixture-hang'), programText(fixturePrograms(q.contextChars)['relay-fixture-hang']), { mode: 0o755 });
  // Before anything is measured, every candidate config selects the prepared programs or the run stops.
  const select = (/** @type {string} */ file, /** @type {string[]} */ missing = []) => selectPrograms(configOf(file), { resolveExecutable: candidateReader.resolveExecutable, programs, fixtureBin, workBin, missing });
  const selected = await select(candidateConfig);
  for (const file of [emptyCandidate, hangConfig, ...(speculative ? [speculative] : [])]) await select(file);
  await select(missingConfig, [target.name]);
  const deployedSelected = deployedReader === null ? null
    : await selectPrograms(deployedSubscribers, { resolveExecutable: deployedReader.resolveExecutable, programs, fixtureBin, workBin, side: 'deployed' });
  const fixtures = {
    baseline: Object.fromEntries([...(deployedSubscribers?.subscribers ?? []).map((/** @type {any} */ s) => [`deployed-relay:${s.name}`, deployedSelected === null ? programOf(s.argv[0]) : deployedSelected[s.name].work]),
      ...migrating.map((/** @type {any} */ b) => [b.name, b.fixture ? programOf(b.fixture) : null])]),
    // An addition dispatch presents itself runs no program, so it has no fixture work.
    candidate: Object.fromEntries([
      ...Object.entries(selected).filter(([name]) => !(presents && name === addition)).map(([name, program]) => [`candidate:${name}`, program.work]),
      ...candidateNativeBranches.map((/** @type {any} */ b) => [b.name, programOf(b.fixture)]),
    ]),
  };
  const expected = { baseline: lists.baseline.length, candidate: lists.candidate.length - (presents ? 1 : 0) + candidateNativeBranches.length };
  // With a declared addition that runs as a command, each timed sample also counts the addressed
  // stand-in's own notes: one per healthy candidate occurrence, none on the baseline.
  const additionNotes = { baseline: 0, candidate: 1 };
  // A native payload of the declared size for this event, built once for the runner and decoder replay.
  const { cwd, input: payload } = buildTimedInput(manifest, { fixture, payloadBytes: q.payloadBytes });
  /** The notice service of one state directory, or null on a route that presents none. @param {string} state */
  const serviceIn = async (state) => presents ? openNoticeService({ relay: candidate, stateDir: state, harness, sessionId: manifest.payload.session_id }) : null;
  /** One timed call. On a route that presents notices it records how many of the notices waiting for it, `waiting`, its
   * reply carries: `presented` must be `waiting.length` on a call alone, and is left to its batch when others share them.
   * @param {any} m @param {string} state @param {'baseline'|'candidate'} side @param {{waiting?: string[], shared?: boolean}} [notices] */
  const sample = async (m, state, side, { waiting = [], shared = false } = {}) => {
    const e = env(state), r = await runBaseline(m, { event, input: payload, ...withCandidate(e), cwd, capture: true });
    const seen = lines(e.RELAY_PILOT_PPID_FILE), relay = r.branches.find((b) => b.name === 'candidate-relay');
    const addressed = addition === null || presents ? null : seen.filter((line) => line.startsWith(`${ADDRESSED_MARKER} `)).length;
    const presented = presents && side === 'candidate' ? waiting.filter((id) => r.branches.some((b) => b.stdout?.includes(id))).length : null;
    const retainedOk = directRetained.every((name) => lines(retainedFile(e, name)).length === 1);
    return { elapsedMs: r.elapsedMs, ok: r.statuses.every((s) => s === 'exited 0') && r.survivors.length === 0 && seen.length === expected[side] && retainedOk
      && (addressed === null || addressed === additionNotes[side]) && (presented === null || shared || presented === waiting.length),
      statuses: r.statuses, survivors: r.survivors, invocations: seen.length, ...(addressed === null ? {} : { addressedInvocations: addressed }), ...(presented === null ? {} : { presented }),
      stderr: side === 'candidate' ? relay?.stderr ?? '' : '', stateDir: state,
      branches: r.branches.map(({ name, startedMs, elapsedMs }) => ({ name, startedMs, elapsedMs })) };
  };
  const loadLog = /** @type {Record<string, string>} */ ({ start: readLoad() });
  const counts = pilot
    ? { warmups: 0, warm: 1, cold: 1, missing: 1, timeout: 1, batches: 1, alone: 1, noneWarmups: 0, none: 1 }
    : { warmups: q.conditions.warm.warmups, warm: q.conditions.warm.samples, cold: q.conditions.cold.samples, missing: q.conditions.missing.samples, timeout: q.conditions.timeout.samples,
      batches: q.conditions.concurrent.batches, alone: q.conditions.supervisorAlone.samples, noneWarmups: q.conditions.noSubscriber.warmups, none: q.conditions.noSubscriber.samples };
  const candidateEvent = candidateOf(candidateConfig);
  /** @type {Record<string, any>} */
  const conditions = {};

  // Supervisor alone: fresh supervisors, each with one no-op child, timed through close.
  const { createChildSupervisor } = await import(pathToFileURL(join(candidate, 'src/child-supervisor.js')).href);
  const aloneState = stateDir('supervisor-alone');
  conditions.supervisorAlone = [];
  for (let i = 0; i < counts.alone; i++) {
    const t0 = performance.now();
    const supervisor = await createChildSupervisor({ deadline: t0 + 10000, sessionHandle: null, recordDir: join(aloneState, 'children') });
    const t1 = performance.now();
    const result = await supervisor.runChild(['/bin/true'], '', { timeoutMs: q.timeoutMs, deadline: t0 + 10000, env: { PATH: '/usr/bin:/bin' }, cwd: '/' });
    const t2 = performance.now(), closed = await supervisor.close(), t3 = performance.now();
    conditions.supervisorAlone.push({ startupMs: t1 - t0, runMs: t2 - t1, cleanupMs: (result.timings?.cleanupMs ?? 0) + (t3 - t2), combinedMs: t3 - t0,
      cleanup: result.cleanup === 'complete' && closed.cleanup === 'complete' ? 'complete' : 'failed' });
  }
  loadLog.supervisorAlone = readLoad();

  // Warm serial: one runtime directory per side, interleaved samples after excluded warmups.
  const warmBase = stateDir('warm-baseline'), warmCand = stateDir('warm-candidate');
  conditions.warm = { baseline: [], candidate: [] };
  const warmService = await serviceIn(warmCand);
  /** One fresh notice for the next candidate call, submitted outside its time. @param {Awaited<ReturnType<typeof serviceIn>>} service */
  const fresh = async (service) => ({ waiting: service === null ? [] : [await service.submit()] });
  try {
    for (let i = 0; i < counts.warmups + counts.warm; i++) {
      const b = await sample(baselineEvent, warmBase, 'baseline'), c = await sample(candidateEvent, warmCand, 'candidate', await fresh(warmService));
      if (i >= counts.warmups) { conditions.warm.baseline.push(b); conditions.warm.candidate.push(c); }
    }
  } finally { await warmService?.close(); }
  loadLog.warm = readLoad();

  // Fresh-process cold: every sample a new process and its own runtime directory.
  conditions.cold = { baseline: [], candidate: [] };
  for (let i = 0; i < counts.cold; i++) {
    conditions.cold.baseline.push(await sample(baselineEvent, stateDir(`cold-baseline-${i}`), 'baseline'));
    const state = stateDir(`cold-candidate-${i}`), service = await serviceIn(state);
    try { conditions.cold.candidate.push(await sample(candidateEvent, state, 'candidate', await fresh(service))); }
    finally { await service?.close(); }
  }
  loadLog.cold = readLoad();

  const refusable = adapter.replies[nativeEvent]?.refuse === true;
  /** @param {any} relay */
  const replyKind = (relay) => failureReplyKind({ adapter, harness, event, stdout: relay.stdout ?? '', stderr: relay.stderr ?? '', exit: exitOf(relay.status) });
  const exitOf = (/** @type {string} */ status) => /^exited (\d+)$/.exec(status) ? Number(/^exited (\d+)$/.exec(status)?.[1]) : null;
  // agy results also keep each failure condition's reply, which shows what reached the harness.
  const replyOf = (/** @type {any} */ relay) => harness === 'agy' ? { stdout: relay.stdout ?? '' } : {};

  // Missing target command: the role's own failure, within the bound, with no fallback executable.
  const missingEvent = candidateOf(missingConfig);
  const expectedFailure = failureExpectation({ harness, event, role: target.role, refusable });
  conditions.missing = [];
  for (let i = 0; i < counts.missing; i++) {
    const e = env(stateDir('missing')), r = await runBaseline(missingEvent, { event, input: payload, ...withCandidate(e), cwd, capture: true });
    const relay = /** @type {any} */ (r.branches.find((b) => b.name === 'candidate-relay')), seen = lines(e.RELAY_PILOT_PPID_FILE).length;
    const observed = replyKind(relay);
    conditions.missing.push({ elapsedMs: r.elapsedMs, ok: exitOf(relay.status) !== null && r.survivors.length === 0 && /EXECUTABLE_NOT_FOUND/.test(`${relay.stdout}${relay.stderr}`),
      expected: expectedFailure, observed, fallback: seen > expected.candidate - 1, survivors: r.survivors, ...replyOf(relay) });
  }
  loadLog.missing = readLoad();

  // Timeout with a grandchild: the group is contained within the bound and nothing survives it. On
  // agy Stop the reply must also be relay's fail-open reply.
  const hangEvent = candidateOf(hangConfig);
  const timeoutExpected = agyStop(harness, event) ? expectedFailure : null;
  conditions.timeout = [];
  for (let i = 0; i < counts.timeout; i++) {
    const e = env(stateDir('timeout')), r = await runBaseline(hangEvent, { event, input: payload, ...withCandidate(e), cwd, capture: true });
    await new Promise((done) => setTimeout(done, 50));
    // Survivors are recorded before the rescue kill, which marks the sample failed.
    const alive = lines(e.RELAY_QUAL_GRANDCHILD_FILE).map(Number).filter((pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').startsWith('sleep'); } catch { return false; } });
    for (const pid of alive) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    const relay = /** @type {any} */ (r.branches.find((b) => b.name === 'candidate-relay'));
    const reply = /** @type {{expected?: string, observed?: string}} */ (timeoutExpected === null ? {} : { expected: timeoutExpected, observed: replyKind(relay) });
    conditions.timeout.push({ elapsedMs: r.elapsedMs, ok: exitOf(relay.status) !== null && lines(e.RELAY_QUAL_GRANDCHILD_FILE).length > 0 && reply.observed === reply.expected,
      cleanup: alive.length === 0 && r.survivors.length === 0 ? 'complete' : 'failed', survivors: [...r.survivors, ...alive.map((pid) => `grandchild ${pid}`)], ...reply, ...replyOf(relay) });
  }
  loadLog.timeout = readLoad();

  // Concurrent: batches of calls at once per side, sharing that side's registry.
  const batchSize = q.conditions.concurrent.batchSize, concBase = stateDir('concurrent-baseline'), concCand = stateDir('concurrent-candidate');
  conditions.concurrent = { baseline: [], candidate: [], lostOccurrences: 0 };
  const concService = await serviceIn(concCand);
  try {
    for (let i = 0; i < counts.batches; i++) {
      conditions.concurrent.baseline.push(...await Promise.all(Array.from({ length: batchSize }, () => sample(baselineEvent, concBase, 'baseline'))));
      // One notice for the whole batch, as parallel tool calls of one session find it: one call presents it.
      const notices = { ...await fresh(concService), shared: true };
      const batch = await Promise.all(Array.from({ length: batchSize }, () => sample(candidateEvent, concCand, 'candidate', notices)));
      conditions.concurrent.lostOccurrences += batch.reduce((n, s) => n + Math.max(0, expected.candidate - s.invocations), 0);
      conditions.concurrent.candidate.push(...batch);
    }
  } finally { await concService?.close(); }
  loadLog.concurrent = readLoad();

  // No-subscriber relay paths and the direct native reader: required diagnostics, never gated.
  const none = /** @type {any} */ ({ candidate: [], native: [], failures: [], starts: {} });
  if (relayed) none.deployed = [];
  if (speculative) none.speculative = [];
  const noneState = { deployed: stateDir('none-deployed'), candidate: stateDir('none-candidate'), native: stateDir('none-native') };
  const plain = async (/** @type {any} */ m, /** @type {string} */ state) => { const e = env(state), r = await runBaseline(m, { event, input: payload, ...withCandidate(e), cwd, capture: true });
    return { elapsedMs: r.elapsedMs, ok: r.statuses.every((s) => s === 'exited 0') && r.survivors.length === 0, statuses: r.statuses, survivors: r.survivors }; };
  const noneEvents = /** @type {[string, any, string][]} */ ([
    ...(relayed && emptyDeployed ? /** @type {[string, any, string][]} */ ([['deployed', single('deployed-empty', hook(manifest.deployed.relayEntry, emptyDeployed, manifest.deployed.outerMs ?? 600000)), noneState.deployed]]) : []),
    ['candidate', single('candidate-empty', hook(join(candidate, 'bin/relay.js'), emptyCandidate, outerMs)), noneState.candidate],
    ['native', single('native', join(fixtureBin, 'relay-fixture-native')), noneState.native],
    // A config whose only subscriber this payload's filter rejects: the supervisor starts speculatively, unused.
    ...(speculative ? /** @type {[string, any, string][]} */ ([['speculative', single('candidate-speculative', hook(join(candidate, 'bin/relay.js'), speculative, outerMs)), stateDir('none-speculative')]]) : [])]);
  for (let i = 0; i < counts.noneWarmups + counts.none; i++) {
    for (const [name, m, state] of noneEvents) {
      const r = await plain(m, state);
      if (i < counts.noneWarmups) continue;
      none[name].push(r.elapsedMs);
      if (!r.ok) none.failures.push({ name, ...r });
    }
  }
  // Observed, not inferred: a spawn of the supervisor process in a probe run.
  for (const [name, config] of /** @type {[string, string|null][]} */ ([['candidate', emptyCandidate], ['speculative', speculative]])) {
    if (!config) continue;
    const probe = await supervisorStarted(config, `${name}-start-probe`);
    if (!probe.ok) none.failures.push({ name: `${name} start probe`, statuses: probe.statuses });
    none.starts[name] = probe.started;
  }
  conditions.noSubscriber = none;
  loadLog.end = readLoad();

  const contested = summarizeLoad(loadLog, cpuTotal, contention);
  const result = {
    schema: 1, mode: pilot ? 'pilot' : 'measure', route: { harness, event, ...(manifest.case === undefined ? {} : { case: manifest.case }), outerMs }, host: execFileSync('uname', ['-n'], { encoding: 'utf8' }).trim(), runtime, node, timeoutMs: q.timeoutMs,
    cpus: cpuTotal, load: loadLog, contested, harnessAncestor,
    candidate: { path: candidate, commit: git(candidate, ['rev-parse', 'HEAD']), dirty: git(candidate, ['status', '--porcelain', '--untracked-files=no']).length > 0,
      entry: join(candidate, 'bin/relay.js'), configSha256: manifest.candidate.configSha256, measuredConfigSha256: sha(candidateConfig), selected },
    manifest, manifestSetSha256: sha(setFile), workloadSha256: sha(workloadFile), deployedDigest, workLists: lists, fixtures,
    ...(deployedSelected === null ? {} : { deployedConfig: { measuredConfigSha256: sha(/** @type {string} */ (deployedConfig)), selected: deployedSelected } }),
    ...(presents ? { addition: { invocation: manifest.candidateOnly, subscriber: addition, inDispatch: true } } : {}),
    ...(addition === null || presents ? {} : { addition: { invocation: manifest.candidateOnly, subscriber: addition, program: selected[addition].path, sha256: selected[addition].sha256, work: selected[addition].work } }),
    ...(notices.length === 0 ? {} : { notices: notices.map((name) => ({ invocation: `candidate:${name}`, subscriber: name, program: selected[name].path, sha256: selected[name].sha256, work: selected[name].work })) }),
    ...(observers.length === 0 ? {} : { observers: observers.map((name) => ({ invocation: `candidate:${name}`, subscriber: name, program: selected[name].path, sha256: selected[name].sha256, work: selected[name].work })) }),
    ...(candidateNativeBranches.length === 0 ? {} : { candidateBranches: candidateNativeBranches.map((/** @type {any} */ b) => ({ name: b.name, fixture: b.fixture, work: programOf(b.fixture) })) }),
    derivedConfigs: { missing: sha(missingConfig), timeout: sha(hangConfig) }, payloadBytes: Buffer.byteLength(payload), conditions,
    label: 'synthetic transport evidence: fixture bodies stand in for policy commands, whose own cost is replayed before each policy cutover',
  };
  const resultFile = join(out, routeDir(manifest), `${runtime}${pilot ? '-pilot' : ''}.json`);
  const tmpFile = `${resultFile}.tmp-${process.pid}`;
  writeFileSync(tmpFile, `${JSON.stringify(result, null, 2)}\n`);
  renameSync(tmpFile, resultFile);
  return 0;
}

// ---- report ----

/** @param {any} result */
function pilotProblems(result) {
  const k = result.conditions, problems = [];
  const each = (/** @type {string} */ name, /** @type {any[]} */ list) => { for (const s of list) if (!s.ok || s.survivors?.length) problems.push(`${name}: ${JSON.stringify(s).slice(0, 400)}`); };
  for (const name of ['warm', 'cold', 'concurrent']) { each(`${name} baseline`, k[name].baseline); each(`${name} candidate`, k[name].candidate); for (const s of k[name].candidate) if (failureDiagnostic(name, s)) problems.push(`${name} candidate diagnostic: ${s.stderr.slice(0, 300)}`); }
  each('missing first command', k.missing); each('timeout with grandchild', k.timeout);
  for (const s of k.missing) if (s.observed !== s.expected || s.fallback) problems.push(`missing first command: expected ${s.expected}, observed ${s.observed}${s.fallback ? ', with fallback' : ''}`);
  for (const s of k.timeout) if (s.cleanup !== 'complete') problems.push('timeout with grandchild: cleanup incomplete');
  for (const s of k.timeout) if ('expected' in s && s.observed !== s.expected) problems.push(`timeout with grandchild: expected ${s.expected}, observed ${s.observed}`);
  const shared = k.concurrent.candidate.reduce((/** @type {number} */ n, /** @type {any} */ s) => n + (s.presented ?? 0), 0);
  if (result.addition?.inDispatch && shared !== 1) problems.push(`concurrent: ${shared} calls presented the batch's one notice`);
  if (k.concurrent.lostOccurrences) problems.push(`concurrent: ${k.concurrent.lostOccurrences} lost occurrence(s)`);
  for (const s of k.supervisorAlone) if (s.cleanup !== 'complete') problems.push('supervisor-alone cleanup incomplete');
  if (k.noSubscriber.failures.length) problems.push(`no-subscriber: ${JSON.stringify(k.noSubscriber.failures).slice(0, 400)}`);
  if (k.noSubscriber.starts.candidate) problems.push('no-subscriber: the empty candidate started a supervisor');
  if ('speculative' in k.noSubscriber.starts && !k.noSubscriber.starts.speculative) problems.push('no-subscriber: the speculative supervisor start was not observed');
  return problems;
}

/** @param {any} result */
function table(result) {
  const k = result.conditions;
  const show = (/** @type {string} */ name, /** @type {number[]} */ v) => v.length ? `  ${name.padEnd(30)} ${Object.entries(statistics(v)).map(([key, x]) => `${key} ${typeof x === 'number' ? x.toFixed(1) : x}`).join('  ')}` : `  ${name}: no samples`;
  return [`${result.route.harness} ${result.route.event}${result.route.case ? ` ${result.route.case}` : ''} (outer ${result.route.outerMs} ms) on ${result.host}, ${result.runtime}, ${result.mode}; candidate ${result.candidate.commit}${result.candidate.dirty ? ' (dirty)' : ''}; baseline ${result.manifest.baselineKind}`,
    show('supervisor-alone combined', k.supervisorAlone.map((/** @type {any} */ s) => s.combinedMs)),
    ...['warm', 'cold', 'concurrent'].flatMap((name) => [show(`${name} baseline`, k[name].baseline.map((/** @type {any} */ s) => s.elapsedMs)), show(`${name} candidate`, k[name].candidate.map((/** @type {any} */ s) => s.elapsedMs))]),
    show('missing first command', k.missing.map((/** @type {any} */ s) => s.elapsedMs)), show('timeout with grandchild', k.timeout.map((/** @type {any} */ s) => s.elapsedMs)),
    ...Object.entries(k.noSubscriber).filter(([name, v]) => name !== 'failures' && Array.isArray(v)).map(([name, v]) => show(`no-subscriber ${name}`, /** @type {number[]} */ (v))),
    `  load ${JSON.stringify(result.load)}`].join('\n');
}

/**
 * Entry point for route qualification. Accepts injectable load/CPU/spawn deps for deterministic tests.
 * @param {string[]} argv
 * @param {{ readLoad?: () => string, cpuCount?: () => number, spawnRoute?: (manifest: any, args: string[], opts: { timeout: number }) => { status: number|null, signal?: string|null, error?: Error } }} [deps]
 */
export async function runMain(argv, deps = {}) {
  const {
    readLoad = readLoadSnapshot,
    cpuCount = () => cpus().length,
    spawnRoute = (_m, args, { timeout }) => spawnSync(process.execPath, args, { stdio: ['ignore', 'inherit', 'inherit'], timeout, killSignal: 'SIGKILL' }),
  } = deps;
  const options = parseArgs(argv);
  if (!options.output) refuse('--output DIR is required');
  const workloadFile = options.workload ?? join(HERE, 'workload.json');
  if (options.prepare) { prepare(resolve(String(options.output)), JSON.parse(readFileSync(workloadFile, 'utf8'))); return 0; }
  if (!options.candidate || !options['baseline-manifest'] || !options.workload) refuse('--candidate, --baseline-manifest and --workload are required');
  if (options.pilot === options.measure) refuse('choose exactly one of --pilot and --measure');
  if (options.one) return runRoute(options, { readLoad, cpuCount });
  const workload = JSON.parse(readFileSync(workloadFile, 'utf8')), out = resolve(String(options.output)), mode = options.pilot ? 'pilot' : 'measure';
  const contention = requireContention(workload);
  resolvePreflightLimit({ cpus: cpuCount(), contention, requireIdle: options['require-idle'] === true, maxLoadPerCore: options.maxLoadPerCore });
  const manifests = manifestsOf(resolve(String(options['baseline-manifest'])));
  const known = manifests.map(routeKey);
  for (const r of options.route) if (!known.includes(r)) refuse(`--route ${r} is not in the manifest set (${known.join(', ')})`);
  const selected = options.route.length ? manifests.filter((m) => options.route.includes(routeKey(m))) : manifests;
  const commit = git(resolve(String(options.candidate)), ['rev-parse', 'HEAD']), setSha = sha(resolve(String(options['baseline-manifest'])));
  mkdirSync(out, { recursive: true });
  let failed = 0;
  /** @type {any[]} */
  const results = [];
  for (const m of selected) {
    const file = join(out, routeDir(m), `${process.version}${mode === 'pilot' ? '-pilot' : ''}.json`);
    const prior = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
    const action = priorRouteAction({ prior, commit, manifestSetSha256: setSha, mode, workload });
    if (action !== 'skip') {
      if (action === 'remeasure') process.stdout.write(`${routeKey(m)}: prior result was inconclusive; re-measuring\n`);
      if (mode === 'measure') {
        const preflight = checkPreflightLoad({
          loadText: readLoad(),
          cpus: cpuCount(),
          contention,
          requireIdle: options['require-idle'] === true,
          maxLoadPerCore: options.maxLoadPerCore,
          allowContested: options['allow-contested'] === true,
        });
        if (!preflight.ok) {
          process.stderr.write(`${preflight.message}\n`);
          return 75;
        }
      }
      // Each route names itself for its harness (becomeHarness), so its hooks have a verified fake harness ancestor.
      const link = presentsInDispatch(m) ? mkdtempSync(join(tmpdir(), 'rq-')) : null;
      const args = [fileURLToPath(import.meta.url), ...argv.filter((a, i, all) => a !== '--route' && all[i - 1] !== '--route'), '--one', routeKey(m), ...(link === null ? [] : ['--state-link', link])];
      const child = spawnRoute(m, args, { timeout: workload.qualification.wallMs });
      if (link !== null) rmSync(link, { recursive: true, force: true });
      if (child.status === 75) return 75;
      if (child.status !== 0 || !existsSync(file)) { failed++; process.stdout.write(`${routeKey(m)}: run failed (${child.error?.message ?? `exit ${child.status ?? child.signal}`}); no result written\n`); continue; }
    }
    const result = JSON.parse(readFileSync(file, 'utf8'));
    results.push(result);
    process.stdout.write(`${table(result)}\n`);
    if (mode === 'pilot') {
      const problems = pilotProblems(result);
      if (problems.length) failed++;
      process.stdout.write(`  pilot: ${problems.length ? `${problems.length} problem(s)\n    ${problems.join('\n    ')}` : 'every condition ran once and cleaned up'}\n`);
    } else {
      // One runtime alone never qualifies a route; report this run's own findings.
      const local = judge([result], workload).failures.filter((f) => !/Node 22 and a development runtime/.test(f));
      if (local.length) failed++;
      process.stdout.write(`  local findings: ${local.length ? local.join('; ') : 'none (needs the other runtime before it can qualify)'}\n`);
    }
  }
  writeFileSync(join(out, `summary-${process.version}-${mode}.txt`), `${results.map(table).join('\n')}\n`);
  return failed ? 1 : 0;
}

if (isEntry(import.meta.url)) {
  try { process.exitCode = await runMain(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`run.mjs: ${/** @type {Error} */ (error).message}\n`); process.exitCode = 2; }
}
