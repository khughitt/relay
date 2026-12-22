#!/usr/bin/env node
// @ts-check
// End-to-end latency of the Claude Code PreToolUse notice presenter (records relay/docs/plans/
// 2026-12-11-addressed-session-notices-plan.md, Task 10). Local processes only: no harness session, model or network.
//
//   node scripts/notice-fast-path.js --baseline RELAY_JS|native [--samples N] [--warmup N] [--output FILE]
//
// Times warm hook invocations, each launched the way a harness launches a hook (/bin/sh -c COMMAND, stdin the native
// payload, timed from spawn to exit), in five configurations run in order:
//   baseline     what the host runs for this event today, named by --baseline: the absolute path of the deployed relay's
//                CLI (bin/relay.js) for an event the deployment already relays, or `native` for a hook shell with no relay;
//   relay        this tree's relay hook with no presenter configured;
//   empty        the presenter configured, nothing pending;
//   pending      the presenter configured, one fresh notice submitted outside each timed sample;
//   unavailable  the presenter configured, the service stopped.
// With a deployed baseline every configuration, the baseline included, also runs one observer that does nothing, the
// deployed composition's own work, so the paths compared do equal work apart from the presenter.
// It reports p50 and p95 per configuration, judges the presenter configurations by their p95 delta from the
// baseline against the warm serial p95 bound in docs/adapters.md ("Route qualification"), and reports their delta from
// relay dispatch alone. The positive path counts the service's mid-turn attempts and the pointers the hook replies
// carry, and refuses to report unless each timed sample ran the presenter once and emitted its notice's pointer.
// Everything runs in a disposable state directory that is removed on exit. This process names itself `claude` in
// /proc/self/comm so the hooks resolve it as their session (Linux only).
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { cpus, loadavg, tmpdir, userInfo } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createProcessOps, paths, readSnapshot } from '../src/index.js';
import { openInbox } from '../src/serve/inbox.js';
import { serveSocket } from '../src/serve/socket.js';
import { servePaths } from '../src/serve/socket-path.js';
import { expectAnswers } from '../src/routes/index.js';
import { isEntry } from './hook-qualification/entry.mjs';
import { statistics } from './hook-qualification/statistics.mjs';
import { assertHarnessAncestor, becomeHarness, hookSessionPid } from './hook-qualification/run.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** The warm serial p95 bound over the baseline a relayed route must meet (docs/adapters.md, "Route qualification"). */
export const P95_BOUND_MS = 100;
export const CONFIGURATIONS = Object.freeze([
  { name: 'baseline', label: 'the named baseline', judged: false, positive: false },
  { name: 'relay', label: 'relay dispatch, no presenter', judged: false, positive: false },
  { name: 'empty', label: 'presenter, nothing pending', judged: true, positive: false },
  { name: 'pending', label: 'presenter, one fresh notice per sample', judged: true, positive: true },
  { name: 'unavailable', label: 'presenter, service unavailable', judged: true, positive: false },
].map((c) => Object.freeze(c)));

/** @param {string} code @param {string} message */
const failure = (code, message) => Object.assign(new Error(message), { code });
/** @param {number} value */
const round = (value) => Math.round(value * 1000) / 1000;

/** @typedef {{ms: number, presenterRuns: number, pointer: boolean, skip?: string|null}} Sample */
/** @typedef {{prepare: (name: string) => Promise<void>, sample: (name: string, index: number) => Promise<Sample>,
 *  finish: (name: string) => Promise<void>}} Runner */

/** Run every configuration in order (warmup samples first, untimed and uncounted) and build the report.
 * @param {{runner: Runner, samples: number, warmup: number, baseline: string}} options */
export async function measure({ runner, samples, warmup, baseline }) {
  if (!Number.isSafeInteger(samples) || samples < 1 || !Number.isSafeInteger(warmup) || warmup < 0) {
    throw failure('INVALID_INPUT', 'samples must be a positive integer and warmup a nonnegative integer');
  }
  /** @type {Record<string, {times: number[], presenterRuns: number, pointers: number, skips: Record<string, number>}>} */
  const results = {};
  for (const { name } of CONFIGURATIONS) {
    await runner.prepare(name);
    try {
      for (let index = 0; index < warmup; index++) await runner.sample(name, index);
      const result = { times: /** @type {number[]} */ ([]), presenterRuns: 0, pointers: 0, skips: /** @type {Record<string, number>} */ ({}) };
      for (let index = warmup; index < warmup + samples; index++) {
        const sample = await runner.sample(name, index);
        result.times.push(sample.ms);
        result.presenterRuns += sample.presenterRuns;
        if (sample.pointer) result.pointers++;
        if (sample.skip) result.skips[sample.skip] = (result.skips[sample.skip] ?? 0) + 1;
      }
      results[name] = result;
    } finally {
      await runner.finish(name);
    }
  }
  for (const { name, positive } of CONFIGURATIONS) {
    const { presenterRuns, pointers } = results[name];
    if (positive && (presenterRuns !== samples || pointers !== samples)) {
      throw failure('COUNT_MISMATCH', `${name}: ${presenterRuns} presenter runs and ${pointers} pointers for ${samples} samples`);
    }
  }
  const stats = Object.fromEntries(CONFIGURATIONS.map(({ name }) => [name, statistics(results[name].times)]));
  /** @param {string} name @param {string} base */
  const delta = (name, base) => ({ p50: round(stats[name].p50 - stats[base].p50), p95: round(stats[name].p95 - stats[base].p95) });
  const configurations = CONFIGURATIONS.map(({ name, label, judged }) => {
    const fromBaseline = name === 'baseline' ? null : delta(name, 'baseline');
    return {
      name, label, count: stats[name].count, p50: round(stats[name].p50), p95: round(stats[name].p95), max: round(stats[name].max),
      fromBaseline, fromRelay: judged ? delta(name, 'relay') : null,
      verdict: judged && fromBaseline ? (fromBaseline.p95 <= P95_BOUND_MS ? 'within' : 'over') : null,
      presenterRuns: results[name].presenterRuns, pointers: results[name].pointers, skips: results[name].skips,
    };
  });
  return { samples, warmup, bound: { p95DeltaMs: P95_BOUND_MS, baseline }, configurations,
    verdict: configurations.some((c) => c.verdict === 'over') ? 'over' : 'within' };
}

// ---- the real runner ----

/** @param {string} value */
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

/** Run one hook the way a harness does and time it from spawn to exit.
 * @param {string} command @param {Record<string, string>} env @param {string} input
 * @returns {Promise<{ms: number, code: number|null, signal: NodeJS.Signals|null, stdout: string, stderr: string}>} */
function runHook(command, env, input) {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    /** @type {import('node:child_process').ChildProcessWithoutNullStreams} */
    const child = spawn('/bin/sh', ['-c', command], { env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000 });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    /** @type {import('node:events').EventEmitter} */ (child).once('error', reject);
    /** @type {import('node:events').EventEmitter} */ (child).once('close', (/** @type {number|null} */ code, /** @type {NodeJS.Signals|null} */ signal) =>
      resolve({ ms: performance.now() - started, code, signal, stdout, stderr }));
    child.stdin.end(input);
  });
}

/** The baseline's subscriber file, in the schema the deployed release reads: schema 2 predates the search path and
 * selected private fields.
 * @param {string} cli the deployed relay's bin/relay.js
 * @param {{observer: Record<string, unknown>, searchPath: string[]}} composition */
async function deployedConfig(cli, { observer, searchPath }) {
  const { SCHEMA } = await import(pathToFileURL(join(dirname(cli), '../src/subscribers.js')).href);
  if (SCHEMA === 2) return { schema: 2, subscribers: [observer] };
  if (SCHEMA === 3) return { schema: 3, searchPath, subscribers: [{ ...observer, privateFields: [] }] };
  throw failure('INVALID_INPUT', `the deployed relay reads subscriber schema ${SCHEMA}, which this script does not write`);
}

/** A disposable relay state, service and sender binding, and a runner over the real hook binary. A setup failure
 * releases what it created before it is thrown.
 * @param {{tmp?: string, entry?: string, baseline: string}} options tmp holds the runner's own directory; entry is the
 *  relay CLI the hooks run; baseline is the deployed relay's CLI, or `native`
 * @returns {Promise<Runner & {close: () => Promise<void>}>} */
export async function createRunner({ tmp = tmpdir(), entry = join(ROOT, 'bin/relay.js'), baseline }) {
  const root = await mkdtemp(join(tmp, 'relay-notice-fast-path-'));
  /** @type {import('node:child_process').ChildProcess|null} */
  let sleeper = null;
  /** @type {{close: () => Promise<void>}|null} */
  let service = null;
  // Releases whatever setup created so far; close and a failed setup both end here.
  const release = async () => {
    await service?.close(); service = null;
    if (sleeper !== null && sleeper.exitCode === null && sleeper.signalCode === null) {
      const exited = new Promise((resolve) => sleeper?.once('exit', resolve));
      sleeper.kill(); await exited;
    }
    await rm(root, { recursive: true, force: true });
  };
  try {
    const env = { RELAY_STATE_DIR: join(root, 'state') }, configDir = join(root, 'config');
    const relayPaths = paths(env);
    const bin = join(root, 'bin'), home = join(root, 'home');
    for (const dir of [relayPaths.stateDir, configDir, bin, home]) await mkdir(dir, { recursive: true, mode: 0o700 });
    await symlink(entry, join(bin, 'relay'));
    await symlink(process.execPath, join(bin, 'node'));
    const searchPath = [bin, '/usr/bin', '/bin'];
    const presenter = { name: 'addressed', role: 'guard', purpose: 'addressed-delivery', kinds: ['before-tool'], harnesses: ['claude-code'],
      nativeEvents: ['PreToolUse'], argv: ['relay', 'addressed', 'context'], privateFields: [], timeoutMs: 3000 };
    // The deployed composition's one PreToolUse subscriber, doing nothing.
    const observer = { name: 'familiar', role: 'observer', registry: 'snapshot', kinds: ['before-tool'], harnesses: ['claude-code'],
      argv: ['true'], timeoutMs: 2000 };
    const shared = baseline === 'native' ? [] : [{ ...observer, privateFields: [] }];
    const configs = { none: join(configDir, 'none.json'), presenter: join(configDir, 'presenter.json'), deployed: join(configDir, 'deployed.json') };
    await writeFile(configs.none, `${JSON.stringify({ schema: 3, searchPath, subscribers: shared })}\n`, { mode: 0o600 });
    await writeFile(configs.presenter, `${JSON.stringify({ schema: 3, searchPath, subscribers: [presenter, ...shared] })}\n`, { mode: 0o600 });
    if (baseline !== 'native') await writeFile(configs.deployed, `${JSON.stringify(await deployedConfig(baseline, { observer, searchPath }))}\n`, { mode: 0o600 });
    // The deployed relay keeps its own state, so neither release reads a registry the other wrote.
    const deployedState = join(root, 'deployed-state');
    await mkdir(deployedState, { mode: 0o700 });
    const hookEnv = { PATH: searchPath.join(':'), HOME: home, USER: userInfo().username, ...env };
    /** @param {string} file @param {string} [cli] */
    const relayCommand = (file, cli = entry) => `${shellQuote(process.execPath)} ${shellQuote(cli)} hook --harness claude-code --outer-ms 60000 --subscribers ${shellQuote(file)} PreToolUse`;
    const commands = /** @type {Record<string, string>} */ ({
      baseline: baseline === 'native' ? ':' : relayCommand(configs.deployed, baseline), relay: relayCommand(configs.none), empty: relayCommand(configs.presenter),
      pending: relayCommand(configs.presenter), unavailable: relayCommand(configs.presenter) });
    const sessionId = `notice-fast-path-${randomUUID()}`;
    const payload = JSON.stringify({ session_id: sessionId, cwd: root, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'true' } });

    // Hooks resolve this process as their Claude Code session; the sender is a sleeper this runner owns.
    becomeHarness('claude-code');
    assertHarnessAncestor(hookSessionPid({ candidate: ROOT, harness: 'claude-code' }));
    const ops = createProcessOps();
    /** @param {number|undefined} pid @returns {import('../src/types.js').Handle} */
    const handle = (pid) => (pid === undefined ? null : ops.handleOf(pid)) ?? (() => { throw failure('SAMPLE_FAILED', `no process handle for ${pid}`); })();
    const recipient = { agentId: `claude-code:${sessionId}`, process: handle(process.pid) };
    sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3600000)'], { stdio: 'ignore' });
    const sender = { agentId: `codex:notice-fast-path-sender-${randomUUID()}`, process: handle(sleeper.pid) };
    // The service's registry view adds the sender's row; only its identity and process are read for bindings.
    const senderRow = /** @type {import('../src/types.js').Agent} */ (/** @type {unknown} */ ({ id: sender.agentId, harness: 'codex', sessionId: sender.agentId.slice('codex:'.length), scope: 'session', process: sender.process }));
    const { inbox } = await openInbox({ stateDir: relayPaths.stateDir, expectAnswers, processOps: ops, addressedAdmission: true, noticeAdmission: true,
      readAgents: async (timing) => ({ ...((await readSnapshot({ paths: relayPaths, ...timing }))?.agents ?? {}), [sender.agentId]: senderRow }) });
    // Every mid-turn presentation makes exactly one attempt: count them where the service receives them.
    let attempts = 0;
    const attemptNotices = inbox.addressed.attemptNotices;
    /** @type {typeof attemptNotices} */
    const counted = (actor, boundary, ...rest) => { if (boundary === 'mid-turn') attempts++; return attemptNotices(actor, boundary, ...rest); };
    inbox.addressed.attemptNotices = counted;
    const socketPath = servePaths(relayPaths.stateDir).socketPath;
    service = await serveSocket({ inbox, socketPath, processOps: ops, log: () => {} });

    // One untimed hook publishes this session's registry row, which the service's binding check needs.
    const first = await runHook(relayCommand(configs.none), hookEnv, payload);
    if (first.code !== 0) throw failure('SAMPLE_FAILED', `registry publication hook exited ${first.code}: ${first.stderr.trim()}`);
    let current = '';
    return {
      prepare: async (name) => {
        current = name;
        if (name === 'unavailable' && service) { await service.close(); service = null; }
      },
      sample: async (name, index) => {
        /** @type {string|null} */
        let id = null;
        if (name === 'pending') {
          const now = Date.now();
          const notice = { schema: 1, id: randomUUID(), kind: 'notice', correlationId: '', from: { kind: 'agent', agentId: sender.agentId },
            to: { kind: 'agent', agentId: recipient.agentId }, createdAt: now, context: { project: null, taskId: null, cwd: root },
            body: { expiresAt: now + 600_000, title: 'fast path', text: `sample ${index}`, level: 'info' } };
          notice.correlationId = notice.id;
          const submitted = await inbox.addressed.submit(sender, recipient, notice);
          if (submitted.error) throw failure('SAMPLE_FAILED', `notice submit refused: ${submitted.error.code}`);
          id = notice.id;
        }
        const before = attempts;
        const result = await runHook(commands[name], name === 'baseline' ? { ...hookEnv, RELAY_STATE_DIR: deployedState } : hookEnv, payload);
        if (result.code !== 0 || result.signal) throw failure('SAMPLE_FAILED', `${name} sample ${index} exited ${result.code ?? result.signal}: ${result.stderr.trim()}`);
        if (/"permissionDecision"\s*:\s*"deny"|updatedInput/.test(result.stdout)) throw failure('SAMPLE_FAILED', `${name} sample ${index} changed the tool call: ${result.stdout}`);
        const skip = /ADDRESSED_DELIVERY_SKIPPED: PreToolUse (\w+)/.exec(result.stderr)?.[1] ?? null;
        return { ms: result.ms, presenterRuns: attempts - before, pointer: id !== null && result.stdout.includes(id), skip };
      },
      finish: async (name) => { if (name !== current) throw failure('INVALID_INPUT', `finish ${name} while ${current} runs`); },
      close: release,
    };
  } catch (error) {
    await release();
    throw error;
  }
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  const options = { samples: 50, warmup: 5, output: /** @type {string|null} */ (null), baseline: '' };
  for (let i = 0; i < argv.length; i++) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === '--samples' || flag === '--warmup') {
      if (!/^\d+$/.test(value ?? '')) throw failure('INVALID_INPUT', `${flag} needs a count`);
      options[flag === '--samples' ? 'samples' : 'warmup'] = Number(value);
      i++;
    } else if (flag === '--output' && value) { options.output = value; i++; }
    else if (flag === '--baseline' && value) { options.baseline = value; i++; }
    else throw failure('INVALID_INPUT', `unknown argument ${flag}`);
  }
  if (options.baseline === '') throw failure('INVALID_INPUT', '--baseline needs the deployed relay CLI this host runs for the event, or native');
  if (options.baseline !== 'native' && !isAbsolute(options.baseline)) throw failure('INVALID_INPUT', '--baseline must be native or an absolute path');
  return options;
}

/** @param {Awaited<ReturnType<typeof measure>>} report */
function table(report) {
  const rows = report.configurations.map((c) => [c.name, c.p50, c.p95, c.fromBaseline?.p95 ?? '', c.fromRelay?.p95 ?? '', c.verdict ?? '',
    c.presenterRuns, c.pointers, Object.entries(c.skips).map(([k, v]) => `${k} ${v}`).join(', ')].join(' | '));
  return [`samples ${report.samples} (after ${report.warmup} warmup), bound p95 +${report.bound.p95DeltaMs} ms over ${report.bound.baseline}: ${report.verdict}`,
    'configuration | p50 ms | p95 ms | p95 from baseline | p95 from relay | verdict | presenter runs | pointers | skips', ...rows].join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (process.platform !== 'linux') throw failure('UNSUPPORTED', 'the fake harness ancestor needs /proc (Linux)');
  const runner = await createRunner({ baseline: options.baseline });
  const stop = () => { runner.close().finally(() => process.exit(130)); };
  process.once('SIGINT', stop).once('SIGTERM', stop);
  try {
    const host = { node: process.version, platform: process.platform, cpus: cpus().length, loadavg: loadavg().map(round),
      commit: execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).trim(),
      dirty: execFileSync('git', ['-C', ROOT, 'status', '--porcelain'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).trim() !== '',
      startedAt: new Date().toISOString() };
    const report = { ...host, ...(await measure({ runner, samples: options.samples, warmup: options.warmup, baseline: options.baseline })) };
    if (options.output) await writeFile(options.output, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`${table(report)}\n`);
    return 0;
  } finally {
    await runner.close();
  }
}

if (isEntry(import.meta.url)) {
  try { process.exitCode = await main(); }
  catch (error) { process.stderr.write(`notice-fast-path: ${/** @type {Error & {code?: string}} */ (error).code ?? 'ERROR'}: ${/** @type {Error} */ (error).message}\n`); process.exitCode = 2; }
}
