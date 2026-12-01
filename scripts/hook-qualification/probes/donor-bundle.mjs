// @ts-check
// The exact inputs of the addressed Stop donor proof: the candidate checkout, both runtimes, the
// Claude Code binary, hq's renderer, the three Stop owner commands and the fixture state they run
// against. A bundle pins them once; the sandbox observes them again and refuses any difference
// (a missing input, a newer build or commit, an edited config or fixture) before a harness starts.
//
//   node donor-bundle.mjs prepare --relay CHECKOUT --renderer HQ_CHECKOUT --refresh HQ_CHECKOUT --familiar CHECKOUT
//     --tasks PATH --claude PATH [--node PATH] [--owner-node PATH] --output NEW_DIR
//   node donor-bundle.mjs check BUNDLE
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { budgetFor, checkBudget, validateSubscribers } from '../../../src/subscribers.js';

/** The Stop binding the deployed donor runs at, whose admission the owner limits need. */
export const DONOR_OUTER_MS = 600000;
/** Where the sandbox places the owner commands, the candidate's relay launcher and the fixture. */
export const SANDBOX = { owners: '/owners', relayBin: '/evidence/run/bin', fixture: '/evidence/donor' };
export const DONOR_STOP = ['familiar', 'tasks-claim-guard', 'harness-state-refresh', 'addressed-delivery'];
/** The owner commands as the rendered config must name them, so the sandbox binds what runs. */
const OWNER_ARGV = /** @type {Record<string, string[]>} */ ({
  familiar: ['env', `${SANDBOX.owners}/d/familiar/bin/familiar`, 'observe'],
  'tasks-claim-guard': ['tasks', 'hook', 'claim-guard'],
  'harness-state-refresh': ['harness-state-refresh'],
});
const RENDERER = 'scripts/addressed-stop-candidate.py';
const RENDER_INPUTS = [RENDERER, 'relay/subscribers.donor-2.template.json', 'harnesses/hook-routes.toml'];
const REFRESH = '.githooks/harness-state-refresh';
const CANDIDATE_FILES = ['bin', 'src', 'scripts/hook-qualification', 'package.json'];
const FAMILIAR_FILES = ['bin', 'src', 'package.json', 'package-lock.json'];
const CLEAN_ENV = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

/** @type {(message: string) => never} */
const fail = (message) => { throw Object.assign(new Error(message), { code: 'DONOR_BUNDLE' }); };
const sha = (/** @type {string|Buffer} */ bytes) => createHash('sha256').update(bytes).digest('hex');

/** @param {string} program @param {string[]} args @param {import('node:child_process').SpawnSyncOptions} [options] */
function checked(program, args, options = {}) {
  const r = spawnSync(program, args, { encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024, env: CLEAN_ENV, ...options });
  if (r.status !== 0) fail(`${program} ${args.slice(0, 3).join(' ')} failed (${r.error?.message ?? r.status ?? r.signal})${r.stderr ? `: ${String(r.stderr).trim()}` : ''}`);
  return String(r.stdout);
}

/** @param {string} label @param {string} path */
function file(label, path) {
  if (!existsSync(path)) fail(`missing input ${label}: ${path}`);
  const real = realpathSync(path);
  return { path: real, sha256: sha(readFileSync(real)) };
}
/** @param {string} label @param {string} path */
const program = (label, path) => { const identity = file(label, path); return { ...identity, version: checked(identity.path, ['--version']).trim() }; };

/** @param {string} label @param {string} dir @param {string[]} paths */
function checkout(label, dir, paths) {
  if (!existsSync(dir)) fail(`missing input ${label}: ${dir}`);
  const git = (/** @type {string[]} */ args) => checked('git', ['-C', dir, ...args]).trim();
  return { path: realpathSync(dir), commit: git(['rev-parse', 'HEAD']), dirty: git(['status', '--porcelain', '--untracked-files=all', '--', ...paths]) !== '' };
}

/**
 * What the named inputs are now.
 * @param {{relay: string, renderer: string, refresh: string, familiar: string, tasks: string, claude: string, node: string, ownerNode: string}} inputs
 */
export function observeDonorInputs(inputs) {
  const renderer = checkout('renderer', inputs.renderer, RENDER_INPUTS);
  const refresh = checkout('harness-state-refresh', inputs.refresh, ['.githooks']);
  const familiar = checkout('familiar', inputs.familiar, FAMILIAR_FILES);
  return {
    candidate: checkout('candidate', inputs.relay, CANDIDATE_FILES),
    node: program('node', inputs.node),
    claude: program('claude', inputs.claude),
    renderer: { ...renderer, files: Object.fromEntries(RENDER_INPUTS.map((path) => [path, file('renderer', join(renderer.path, path)).sha256])) },
    owners: {
      'tasks-claim-guard': program('tasks', inputs.tasks),
      familiar: { ...familiar, launcher: file('familiar', join(familiar.path, 'bin', 'familiar')).sha256,
        dependencies: file('familiar dependencies', join(familiar.path, 'node_modules', '.package-lock.json')).sha256 },
      'harness-state-refresh': { ...refresh, script: file('harness-state-refresh', join(refresh.path, REFRESH)).sha256 },
      runtime: program('owner node', inputs.ownerNode),
    },
  };
}

/** The first place two identities differ, as a dotted path. @param {any} pinned @param {any} found @param {string} at @returns {string|null} */
function difference(pinned, found, at) {
  if (pinned !== null && typeof pinned === 'object' && found !== null && typeof found === 'object') {
    for (const key of new Set([...Object.keys(pinned), ...Object.keys(found)])) {
      const d = difference(pinned[key], found[key], at ? `${at}.${key}` : key);
      if (d) return d;
    }
    return null;
  }
  return isDeepStrictEqual(pinned, found) ? null : `${at} (pinned ${JSON.stringify(pinned)}, found ${JSON.stringify(found)})`;
}

/** A digest of a directory's files and links, by relative path. @param {string} root */
function treeDigest(root) {
  /** @type {string[]} */
  const lines = [];
  const walk = (/** @type {string} */ rel) => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const path = join(rel, name), stat = lstatSync(join(root, path));
      if (stat.isDirectory()) walk(path);
      else if (stat.isSymbolicLink()) lines.push(`link ${readlinkSync(join(root, path))}  ${path}`);
      else lines.push(`${(stat.mode & 0o111) ? 'exec' : 'file'} ${sha(readFileSync(join(root, path)))}  ${path}`);
    }
  };
  walk('');
  return sha(`${lines.join('\n')}\n`);
}

/** @param {any} config */
function stopSubscribers(config) {
  return config.subscribers.filter((/** @type {any} */ s) => s.kinds.includes('turn-end') && (s.harnesses === null || s.harnesses.includes('claude-code'))
    && (s.nativeEvents === null || s.nativeEvents.includes('Stop')));
}

/**
 * Pins the inputs, renders hq's candidate at the sandbox paths and seeds the fixture state into a
 * new bundle directory. Refuses uncommitted inputs and a render that is not the donor's four Stop
 * subscribers admitted at the deployed Stop binding.
 * @param {Parameters<typeof observeDonorInputs>[0]} inputs @param {string} output
 */
export function prepareDonorBundle(inputs, output) {
  const identity = observeDonorInputs(inputs);
  for (const [label, entry] of /** @type {[string, {dirty: boolean}][]} */ ([['candidate', identity.candidate], ['renderer', identity.renderer],
    ['harness-state-refresh', identity.owners['harness-state-refresh']], ['familiar', identity.owners.familiar]])) {
    if (entry.dirty) fail(`${label} has uncommitted changes; a bundle pins committed inputs`);
  }
  const root = resolve(output);
  if (existsSync(root)) fail('choose a new bundle directory');
  mkdirSync(root, { mode: 0o700 });
  try {
    const fixture = join(root, 'fixture');
    mkdirSync(fixture, { mode: 0o700 });
    const rendered = checked('python3', ['-I', join(identity.renderer.path, RENDERER), '--home', SANDBOX.owners, '--relay-bin-dir', SANDBOX.relayBin], { cwd: root });
    const config = validateSubscribers(JSON.parse(rendered));
    const stop = stopSubscribers(config);
    if (!isDeepStrictEqual(stop.map((/** @type {any} */ s) => s.name), DONOR_STOP)) fail(`the rendered Stop subscribers are ${stop.map((/** @type {any} */ s) => s.name).join(', ')}, not ${DONOR_STOP.join(', ')}`);
    for (const s of stop) if (OWNER_ARGV[s.name] && !isDeepStrictEqual(s.argv, OWNER_ARGV[s.name])) fail(`rendered ${s.name} runs ${s.argv.join(' ')}, not the command the bundle binds`);
    if (config.searchPath[0] !== SANDBOX.relayBin || !config.searchPath.includes(`${SANDBOX.owners}/.local/bin`) || !config.searchPath.includes(`${SANDBOX.owners}/.cargo/bin`)) {
      fail('the rendered search path does not start at the candidate launcher and list the owner directories');
    }
    const budget = budgetFor({ harness: 'claude-code', nativeEvent: 'Stop', outerMs: DONOR_OUTER_MS });
    checkBudget(config, budget, { harness: 'claude-code', kind: 'turn-end', nativeEvent: 'Stop' });
    writeFileSync(join(fixture, 'stop.json'), rendered, { mode: 0o600 });
    // The refresh owner works on the checkout it lives in: a private clone at the pinned commit.
    const refresh = identity.owners['harness-state-refresh'], hq = join(fixture, 'hq');
    checked('git', ['clone', '--quiet', '--no-hardlinks', '--no-checkout', refresh.path, hq]);
    checked('git', ['-C', hq, 'checkout', '--quiet', '--detach', refresh.commit]);
    const filters = spawnSync('git', ['-C', refresh.path, 'config', '--get-regexp', '^filter\\.harness-state\\.'], { encoding: 'utf8', env: CLEAN_ENV });
    for (const line of (filters.status === 0 ? filters.stdout : '').split('\n').filter(Boolean)) {
      const [key, ...value] = line.split(' ');
      checked('git', ['-C', hq, 'config', key, value.join(' ')]);
    }
    const manifest = { schema: 1, kind: 'addressed-donor-bundle', inputs: { ...inputs }, identity, sandbox: SANDBOX,
      config: { path: 'fixture/stop.json', sha256: sha(rendered), stop: DONOR_STOP, outerMs: DONOR_OUTER_MS, admittedMs: budget.subscribersMs,
        limits: Object.fromEntries(stop.map((/** @type {any} */ s) => [s.name, s.timeoutMs])) },
      fixture: { sha256: treeDigest(fixture) } };
    writeFileSync(join(root, 'donor-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    return manifest;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Observes a bundle's pinned inputs again and refuses the first difference. Returns its manifest.
 * @param {string} bundle
 */
export function checkDonorBundle(bundle) {
  const root = resolve(bundle), manifestFile = join(root, 'donor-manifest.json');
  if (!existsSync(manifestFile)) fail(`missing input bundle manifest: ${manifestFile}`);
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  if (manifest?.schema !== 1 || manifest.kind !== 'addressed-donor-bundle') fail('not an addressed donor bundle');
  if (!isDeepStrictEqual(manifest.sandbox, SANDBOX) || manifest.config?.outerMs !== DONOR_OUTER_MS) fail('the bundle names other sandbox paths or another Stop binding');
  const changed = difference(manifest.identity, observeDonorInputs(manifest.inputs), '');
  if (changed) fail(`a pinned input changed: ${changed}`);
  const config = join(root, manifest.config.path);
  if (!existsSync(config) || sha(readFileSync(config)) !== manifest.config.sha256) fail('the bundle config differs from its pinned digest');
  if (treeDigest(join(root, 'fixture')) !== manifest.fixture.sha256) fail('the bundle fixture state differs from its pinned digest');
  return manifest;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...args] = process.argv.slice(2);
  try {
    if (mode === 'prepare') {
      const { values } = parseArgs({ args, options: Object.fromEntries(['relay', 'renderer', 'refresh', 'familiar', 'tasks', 'claude', 'node', 'owner-node', 'output']
        .map((key) => [key, { type: /** @type {'string'} */ ('string') }])) });
      for (const key of ['relay', 'renderer', 'refresh', 'familiar', 'tasks', 'claude', 'output']) if (!values[key]) fail(`prepare needs --${key}`);
      const manifest = prepareDonorBundle({ relay: String(values.relay), renderer: String(values.renderer), refresh: String(values.refresh), familiar: String(values.familiar),
        tasks: String(values.tasks), claude: String(values.claude), node: values.node ?? process.execPath, ownerNode: values['owner-node'] ?? '/usr/bin/node' }, String(values.output));
      process.stdout.write(`${sha(readFileSync(join(resolve(String(values.output)), 'donor-manifest.json')))}  config ${manifest.config.sha256}\n`);
    } else if (mode === 'check' && args.length === 1) {
      const manifest = checkDonorBundle(args[0]);
      process.stdout.write(`unchanged: candidate ${manifest.identity.candidate.commit} config ${manifest.config.sha256}\n`);
    } else fail('usage: donor-bundle.mjs prepare ... --output NEW_DIR | check BUNDLE');
  } catch (error) {
    process.stderr.write(`donor bundle: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  }
}
