// @ts-check
// Install, inspect and roll back harness bindings.
import { realpathSync, readFileSync, existsSync, statSync, accessSync, constants } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { relayError } from '../protocol.js';

const { engines } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
/** @param {string} message */
const usage = (message) => relayError('USAGE', message);

// The node an installed hook command runs, named by the operator: written as given, never
// resolved, so a stable shim stays a shim.
/** @param {string} path @param {string} harness @param {NodeJS.ProcessEnv} env */
function explicitNode(path, harness, env) {
  if (harness === 'opencode') throw usage('--node exists only for claude-code and codex');
  if (!isAbsolute(path)) throw usage(`--node must be an absolute path, got ${JSON.stringify(path)}`);
  let file;
  try { file = statSync(path, { throwIfNoEntry: false }); } catch (caught) { const error = /** @type {import('../types.js').Failure} */ (caught); throw usage(`--node ${path} cannot be inspected: ${error.code}`); }
  const notExecutable = () => usage(`--node ${path} is not an executable file`);
  if (!file) throw usage(`--node ${path} does not exist`);
  if (!file.isFile()) throw notExecutable();
  try { accessSync(path, constants.X_OK); } catch { throw notExecutable(); }
  // It runs relay in every hook, so it must meet relay's own engines floor: a hook that cannot
  // start under it fails silently, the very failure --node exists to avoid.
  let reported;
  try { reported = execFileSync(path, ['--version'], { env, encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL', stdio: 'pipe' }).trim(); }
  catch (caught) { const error = /** @type {import('../types.js').Failure} */ (caught); throw usage(`--node ${path} --version failed: ${error.code ?? error.signal ?? `exit ${error.status}`}`); }
  const major = /^v(\d+)\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.exec(reported)?.[1], floor = Number((/** @type {RegExpExecArray} */ (/^>=(\d+)$/.exec(engines.node)))[1]);
  if (!major) throw usage(`--node ${path} does not report a Node version: ${JSON.stringify(reported.split('\n', 1)[0])}`);
  if (Number(major) < floor) throw usage(`--node ${path} is Node ${reported}; relay needs ${engines.node}`);
  return path;
}
// The installed harness's version, as its --version prints it ("2.1.322 (Claude Code)", "codex-cli 0.167.2").
/** @param {string} harness @param {NodeJS.ProcessEnv} env */
function harnessVersionOf(harness, env) {
  const command = harness === 'claude-code' ? 'claude' : harness;
  let text;
  try { text = execFileSync(command, ['--version'], { env, encoding: 'utf8', timeout: 10000, stdio: 'pipe' }); }
  catch (error) { throw relayError('HARNESS_UNAVAILABLE', `cannot read the installed ${harness} version`, error); }
  const version = text.trim().split(/\s+/).find((word) => /^\d+\.\d+\.\d+/.test(word));
  if (!version) throw relayError('HARNESS_UNAVAILABLE', `${command} --version printed no version: ${JSON.stringify(text.trim().split('\n', 1)[0])}`);
  return version;
}
/** @param {string} relayBin */
const installedCommit = async (relayBin) => (await import('../install/pair.js')).relayCommitOf(relayBin);

/** @typedef {{harnessVersion?: (harness: string) => string,
 * relayCommit?: typeof installedCommit}} InstallDeps */

/** @param {import('./output.js').Flags} f @param {import("./output.js").CliOutput} output @param {NodeJS.ProcessEnv} env @param {InstallDeps} deps */
export async function install(f, {mode, silent, out, err}, env, {
  harnessVersion = (harness) => harnessVersionOf(harness, env), relayCommit = installedCommit,
}) {
  const harness = f['--harness'];
  if (!harness || !f['--subscribers'] || (f['--apply'] && !f['--artifact'])) throw usage('install requires --harness, --subscribers, and --artifact with --apply');
  const withAsk = f['--with'] === 'ask';
  if (withAsk && harness !== 'claude-code') throw usage('--with ask exists only for claude-code');
  if (harness === 'opencode' && (!f['--config-dir'] || f['--target'])
    || harness !== 'opencode' && (!f['--target'] || f['--config-dir'])) throw usage('install target does not match harness');
  const nodeBin = f['--node'] ? explicitNode(f['--node'], harness, env) : process.execPath;
  const { loadSubscribersFrom } = await import('../subscribers.js');
  const subscribersPath = f['--subscribers'], subscribers = await loadSubscribersFrom(subscribersPath);
  const evidence = f['--evidence'] ? (await import('../install/capabilities.js')).parseEvidence(readFileSync(f['--evidence'], 'utf8')) : null;
  const relayBin = realpathSync(process.argv[1]); let artifact;
  const events = /** @type {string[]|undefined} */ (/** @type {unknown} */ (f['--event']));
  if (harness === 'opencode' && (f['--qualification'] || f['--session-mode'] || events)) throw usage('--qualification, --session-mode and --event exist only for claude-code and codex');
  if (f['--qualification'] && !f['--session-mode']) throw usage('--qualification requires --session-mode naming the session mode the routes were qualified in');
  if (f['--observations'] && !f['--qualification']) throw usage('--observations requires --qualification: the shared file adds contract observations to a committed record');
  // The route proof (docs/adapters.md, "Route qualification") and the identity it must match:
  // the installed harness version, the explicit session mode, this platform, the commit this
  // relay was installed from, and the subscriber file's bytes. The committed record is merged
  // with the probing host's shared observations file (--observations), then the observations in
  // the host contract store under relay's state directory, which come last and so win ties.
  const store = harness === 'opencode' ? null : await import('../qualification/index.js');
  const storeFile = store && store.storePath(harness, env);
  const qualification = f['--qualification'] ? (await import('../install/qualification.js')).parseQualification(readFileSync(f['--qualification'], 'utf8')) : null;
  const observations = qualification && store && storeFile ? [
    ...f['--observations'] ? await store.readSharedObservations(f['--observations'], harness) : [],
    ...await store.readContractObservations(storeFile, harness)] : [];
  const installedVersion = withAsk || qualification ? harnessVersion(harness) : undefined;
  let identity;
  if (qualification) {
    const { commit, source } = await relayCommit(relayBin);
    if (commit === null) throw relayError('UNQUALIFIED_ROUTE', `cannot determine the relay commit this installation runs (${source}); qualification is bound to one`);
    identity = { harness, version: /** @type {string} */ (installedVersion), mode: f['--session-mode'], platform: process.platform, relayCommit: commit,
      configDigest: (await import('node:crypto')).createHash('sha256').update(readFileSync(subscribersPath)).digest('hex') };
  }
  /** @type {string[]} */
  const carried = [];
  const plan = { target: f['--target'], text: f['--target'] ? readFileSync(f['--target'], 'utf8') : '', relayBin, nodeBin, subscribersPath, subscribers, evidence, retireFamiliar: f['--retire'], events,
    qualification, observations, identity, warn: (/** @type {string} */ warning) => { carried.push(warning); } };
  if (harness === 'claude-code') artifact = (await import('../install/claude-code.js')).planClaudeCode({ ...plan, withAsk, installedVersion });
  else if (harness === 'codex') artifact = (await import('../install/codex.js')).planCodex(plan);
  else { const dir = f['--config-dir'], read = (/** @type {string} */ name) => { const path = join(dir, name); return existsSync(path) ? readFileSync(path, 'utf8') : null; }; artifact = (await import('../install/opencode.js')).planOpenCode({ configDir: dir, json: read('opencode.json'), jsonc: read('opencode.jsonc'), relayPlugin: fileURLToPath(new URL('../../integrations/opencode/plugin.js', import.meta.url)), subscribers }); }
  if (f['--apply']) {
    (await import('../install/atomic.js')).applyArtifact(f['--artifact'], artifact);
    // Each target the cutover changed, with its retained artifact and the recovery command a
    // drift alarm points to (relay keeps no other install record).
    if (store && storeFile && artifact.changes.length) {
      const { recoveryCommand } = await import('../install/pair.js'), path = resolve(f['--artifact']), at = new Date().toISOString();
      const cutovers = artifact.changes.map((change) => ({ target: change.path, artifact: path, at,
        recoveryCommand: recoveryCommand({ harness, before: change.before, nodeBin, relayBin, artifact: path }) }));
      // The settings are already written: an unrecorded cutover leaves this error as its only
      // record besides the artifact, so it carries what the store would have held.
      try { await store.recordCutovers(storeFile, harness, cutovers); }
      catch (caught) {
        const cause = /** @type {import('../types.js').Failure} */ (caught);
        throw relayError('CUTOVER_UNRECORDED', `the cutover was applied (artifact ${path}), but its record could not be written to the contract store ${storeFile}`
          + ` (${cause.code ?? 'error'}: ${cause.message}). Keep the artifact: no other record of this cutover exists, and a drift alarm will report none for its targets.`
          + ` Undo it with: ${cutovers.map((c) => `${c.recoveryCommand} (target ${c.target})`).join('; ')}`, cause);
      }
    }
  }
  // After the apply, so a failure still leaves one error envelope alone on stderr.
  if (harness !== 'opencode') {
    const { versionWarnings } = await import('../install/hooks.js');
    await err([...carried, ...versionWarnings({ nodeBin, relayBin })].map((w) => `relay: warning: ${w}\n`).join(''));
  }
  if (!silent) {
    if (mode === 'json') await out(`${JSON.stringify(artifact)}\n`);
    else await out(`harness=${artifact.harness} changes=${artifact.changes.length}\n`);
  }
  return 0;
}

/** @param {import('./output.js').Flags} f @param {import("./output.js").CliOutput} output */
export async function pairs(f, {mode, out}) {
  if (!f['--harness'] || !f['--target'] || Object.keys(f).length !== 2) throw usage('pairs requires --harness and --target');
  const { relayPairs, pairDigests } = await import('../install/pair.js');
  const pairs = relayPairs({ harness: f['--harness'], text: readFileSync(f['--target'], 'utf8') }).map((pair) => pairDigests(pair));
  if (mode === 'json') await out(`${JSON.stringify(pairs)}\n`);
  else await out(pairs.map((p) => `${p.events.join(',')}\n  node=${p.node ?? '-'} ${p.nodeDigest ?? ''}\n  relay=${p.relay} ${p.binaryDigest}\n  subscribers=${p.subscribers ?? '-'} ${p.configDigest ?? ''}\n`).join(''));
  return 0;
}

/** @param {import('./output.js').Flags} f */
export async function rollback(f) {
  if (!f['--artifact'] || Object.keys(f).length !== 1) throw usage('rollback requires only --artifact FILE');
  const text = readFileSync(f['--artifact'], 'utf8');
  let artifact;
  try { artifact = JSON.parse(text); }
  catch (cause) { throw relayError('INVALID_ARTIFACT', `invalid artifact: ${f['--artifact']} is not valid JSON`, cause); }
  (await import('../install/atomic.js')).rollbackArtifact(artifact);
  return 0; // output = "none": nothing on success in any mode
}
