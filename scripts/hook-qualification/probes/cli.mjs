// @ts-check
// Repeatable agent-driven live hook probes: a real harness (interactive in a private tmux server, or a
// probe's print turns: Claude Code `-p`, Codex `codex exec`), a scratch home, an allowlisted environment, a loopback
// stub model, and relay at an explicit checkout on the installer's own bindings. Each run writes its raw
// evidence and verdict.json into a new run directory; nothing outside it changes, and no host hook,
// setting, PATH entry or service is touched.
//
//   node cli.mjs run --harness claude-code|codex --probe NAME --output DIR [--mode interactive|print] [--relay CHECKOUT] [--harness-bin PATH]
//   node cli.mjs verdict DIR...
//   node cli.mjs list
//
// `run` refuses unless only the loopback interface is visible (run it under
// `bwrap --dev-bind / / --unshare-net --die-with-parent`), so no request can leave the host.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STUB, codexExecTurns, delay, ownedProcesses, printTurns, privateTmux } from '../live.mjs';
import { loadRun, judgeRun } from './verdict.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUB = join(HERE, 'subscriber.mjs');
const ROOT = join(HERE, '../../..');
const fail = (/** @type {string} */ message) => { throw new Error(message); };

/** @returns {string[]} the interfaces /proc/net/dev lists */
export function interfaces(text = readFileSync('/proc/net/dev', 'utf8')) {
  return text.split('\n').slice(2).map((line) => line.split(':')[0].trim()).filter(Boolean);
}

/**
 * A checkout's commit and whether the named paths are dirty: relay's runtime for the relay under test (a dirty
 * run fails its verdict), the probe tooling for the tool that ran it.
 * @param {string} checkout @param {string[]} paths
 */
export function checkoutIdentity(checkout, paths) {
  const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (/** @type {string[]} */ args) => spawnSync('git', ['-C', checkout, ...args], { encoding: 'utf8', env });
  const head = git(['rev-parse', 'HEAD']);
  if (head.status !== 0) fail(`cannot read the relay checkout's commit: ${head.stderr}`);
  const status = git(['status', '--porcelain', '--', ...paths]);
  if (status.status !== 0) fail(`cannot read the relay checkout's status: ${status.stderr}`);
  return { commit: head.stdout.trim(), dirty: status.stdout.trim() !== '' };
}

/**
 * A probe-subscriber spec as schema-3 config: argv names a wrapper on the run's own searchPath.
 * @param {{name: string, role: string, kinds: string[], harness: string, mode: string[], timeoutMs?: number, tools?: string[], registry?: string, command?: string}} spec
 * @param {string} subsDir
 */
export function subscriber(spec, subsDir) {
  const { name, role, kinds, harness, mode, timeoutMs = 5000, tools, registry, command = 'relay-probe-sub' } = spec;
  return { name, role, harnesses: [harness], kinds, argv: [command, ...(command === 'relay-probe-sub' ? [subsDir] : []), ...mode], timeoutMs,
    ...(tools ? { tools } : {}), ...(role === 'observer' ? { registry: registry ?? 'occurrence' } : {}) };
}

/**
 * The settings relay's own installer writes for every binding (none when relay is false), with each
 * relay entry's harness timeout optionally lowered and native groups appended per event.
 * @param {{planHooks: Function, selectBindings: Function, harness: string, node: string, relayBin: string, subscribersPath: string, relay?: boolean,
 *   timeoutSeconds?: number|null, natives?: Record<string, {matcher?: string, command: string, timeout?: number}[]>}} options
 */
export function hookSettings({ planHooks, selectBindings, harness, node, relayBin, subscribersPath, relay = true, timeoutSeconds = null, natives = {} }) {
  const settings = relay ? JSON.parse(planHooks({ text: '{}', harness, relayBin, nodeBin: node, subscribersPath, bindings: selectBindings(harness) })) : { hooks: {} };
  if (timeoutSeconds !== null) for (const groups of Object.values(settings.hooks)) for (const group of groups) for (const hook of group.hooks) hook.timeout = timeoutSeconds;
  for (const [event, groups] of Object.entries(natives)) {
    settings.hooks[event] ??= [];
    for (const { matcher, command, timeout = 30 } of groups) settings.hooks[event].push({ ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: 'command', command, timeout }] });
  }
  return settings;
}

/**
 * The pids of a process and its ancestors, read from a /proc-shaped directory: the runner's own launchers
 * (timeout, bwrap, a shell) name the run directory in their argv and must never be treated as run processes.
 * @param {string} proc @param {number} self @param {number} parent
 */
export function ancestry(proc, self, parent) {
  const pids = new Set([self]);
  for (let pid = parent; pid > 1 && !pids.has(pid);) {
    pids.add(pid);
    try { pid = Number(readFileSync(join(proc, String(pid), 'stat'), 'utf8').replace(/^.*\) /s, '').split(' ')[1]); } catch { break; }
  }
  return pids;
}

/**
 * Processes outside the caller's ancestry whose argv satisfies match.
 * @param {(argv: string[]) => boolean} match
 * @param {{proc?: string, self?: number, parent?: number}} [options]
 */
export function scanProcesses(match, { proc = '/proc', self = process.pid, parent = process.ppid } = {}) {
  const found = [], own = ancestry(proc, self, parent);
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name) || own.has(Number(name))) continue;
    let argv;
    try { argv = readFileSync(join(proc, name, 'cmdline'), 'utf8').split('\0').filter(Boolean); } catch { continue; }
    if (match(argv)) found.push({ pid: Number(name), argv });
  }
  return found;
}

/**
 * A run's own leftover: a process executing one of its programs (the executable, or the script node or sh
 * runs) whose remaining arguments name a path inside the run directory on a path boundary. A reader of a
 * run file (tail, an editor, grep) executes none of the programs, and a sibling run whose directory merely
 * shares this one's prefix names no path inside it.
 * @param {string[]} argv @param {{root: string, programs: string[]}} run
 */
export function ownedByRun(argv, { root, programs }) {
  const at = programs.includes(argv[0]) ? 0 : /(?:^|\/)(?:node|sh)$/.test(argv[0] ?? '') && programs.includes(argv[1]) ? 1 : -1;
  return at >= 0 && argv.slice(at + 1).some((arg) => arg === root || arg.startsWith(`${root}/`));
}

/**
 * Watches the run's probe subscribers (lifetimes) and, when killAfterMs is set, sends SIGTERM to every
 * relay hook process of the run once it has lived that long. Both stop with stop().
 * @param {{subsDir: string, subscribersPath: string, relayBin: string, killAfterMs?: number|null}} options
 */
function watchProcesses({ subsDir, subscribersPath, relayBin, killAfterMs = null }) {
  /** @type {Map<number, {pid: number, args: string[], firstSeen: number, lastSeen: number}>} */
  const lifetimes = new Map();
  /** @type {Map<number, number>} */
  const hooks = new Map();
  /** @type {{at: number, pid: number, event: string}[]} */
  const kills = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const now = Date.now();
      for (const { pid, argv } of scanProcesses((argv) => argv.includes(SUB) && argv.includes(subsDir))) {
        const seen = lifetimes.get(pid) ?? { pid, args: argv.slice(argv.indexOf(subsDir) + 1), firstSeen: now, lastSeen: now };
        seen.lastSeen = now; lifetimes.set(pid, seen);
      }
      if (killAfterMs !== null) {
        for (const { pid, argv } of scanProcesses((argv) => argv.includes(relayBin) && argv.includes('hook') && argv.includes(subscribersPath))) {
          if (!hooks.has(pid)) hooks.set(pid, now);
          if (now - /** @type {number} */ (hooks.get(pid)) >= killAfterMs && !kills.some((kill) => kill.pid === pid)) {
            try { process.kill(pid, 'SIGTERM'); kills.push({ at: now, pid, event: /** @type {string} */ (argv.at(-1)) }); } catch {}
          }
        }
      }
      await delay(killAfterMs !== null ? 100 : 250);
    }
  })();
  return {
    async stop() { running = false; await loop; return { lifetimes: [...lifetimes.values()], kills }; },
  };
}

/** @param {string} checkout */
async function candidateModules(checkout) {
  const load = (/** @type {string} */ path) => import(pathToFileURL(join(checkout, path)).href);
  const [{ planHooks, selectBindings }, { validateSubscribers, budgetFor, checkBudget }] = await Promise.all([load('src/install/hooks.js'), load('src/subscribers.js')]);
  return { planHooks, selectBindings, validateSubscribers, budgetFor, checkBudget };
}

/** The print driver each harness's print turns run through. */
const PRINT_DRIVERS = { 'claude-code': printTurns, codex: codexExecTurns };

/** @type {Record<string, () => Promise<any>>} */
const HARNESSES = {
  'claude-code': () => import('./claude.mjs'),
  codex: () => import('./codex.mjs'),
};

/**
 * Run one probe. The harness module supplies the subscribers, natives, model program, expectations
 * and keystroke flow (or, in print mode, the probe's `print` turns and expectations, run through the
 * harness's print driver); the probe context carries the session mode for mode-aware model programs.
 * This function owns the run directory, relay wiring, monitoring and cleanup. `network` lists the visible interfaces.
 * @param {{harness: string, probe: string, output: string, mode?: string, relay?: string, harnessBin?: string, node?: string, network?: () => string[]}} options
 */
export async function runProbe({ harness, probe, output, mode = 'interactive', relay = ROOT, harnessBin, node = process.execPath, network = interfaces }) {
  const visible = network();
  if (visible.length !== 1 || visible[0] !== 'lo') fail(`refusing to run: interfaces ${visible.join(', ')} are visible; run under bwrap --unshare-net so only loopback exists`);
  if (!Object.hasOwn(HARNESSES, harness)) fail(`unknown harness ${harness}`);
  if (!['interactive', 'print'].includes(mode)) fail(`unknown session mode ${mode}; choose interactive or print`);
  const module = await HARNESSES[harness]();
  const definition = module.PROBES[probe] ?? fail(`unknown ${harness} probe ${probe}; choose from ${Object.keys(module.PROBES).join(', ')}`);
  const print = mode === 'print' ? definition.print ?? fail(`the ${harness} ${probe} probe has no print-mode program`) : null;
  const expect = print ? print.expect : definition.expect;
  const checkout = resolve(relay), relayBin = join(checkout, 'bin/relay.js');
  if (!existsSync(relayBin)) fail(`${checkout} is not a relay checkout`);
  const identity = checkoutIdentity(checkout, ['bin', 'src', 'package.json']);
  const tool = checkoutIdentity(ROOT, ['scripts/hook-qualification', 'scripts/codex-question']);
  const root = resolve(output);
  if (existsSync(root)) fail(`${root} exists; use a new run directory`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dirs = Object.fromEntries(['subs', 'native', 'state', 'cfg', 'bin', 'work', 'requests'].map((name) => [name, join(root, name)]));
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  const log = (/** @type {string} */ message) => writeFileSync(join(root, 'driver.log'), `${new Date().toISOString()} ${message}\n`, { flag: 'a', mode: 0o600 });

  writeFileSync(join(dirs.bin, 'relay-probe-sub'), `#!/bin/sh\nexec '${node}' '${SUB}' "$@"\n`, { mode: 0o700 });
  // A shell observer for routes whose budget admits only a few milliseconds (Codex SessionEnd: 50 ms).
  writeFileSync(join(dirs.bin, 'relay-probe-quick'), `#!/bin/sh\ncat > "${dirs.subs}/$(date +%s%3N)-$$-observe-$1.json"\n`, { mode: 0o700 });
  const candidate = await candidateModules(checkout);
  const ctx = { root, dirs, marker, node, sub: SUB, harness, mode };
  const subscribersPath = join(dirs.cfg, 'subscribers.json');
  const config = { schema: 3, searchPath: [dirs.bin, '/usr/bin', '/bin'], subscribers: definition.subscribers(ctx).map((/** @type {any} */ spec) => subscriber({ ...spec, harness }, dirs.subs)) };
  const validated = candidate.validateSubscribers(config);
  for (const binding of definition.relay === false ? [] : candidate.selectBindings(harness)) {
    const nativeEvent = binding.event;
    candidate.checkBudget(validated, candidate.budgetFor({ harness, nativeEvent, outerMs: binding.outerMs }), { harness, kind: module.KINDS[binding.event], nativeEvent });
  }
  writeFileSync(subscribersPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(dirs.cfg, 0o700);
  const settings = hookSettings({ ...candidate, harness, node, relayBin, subscribersPath, relay: definition.relay !== false,
    timeoutSeconds: definition.harnessTimeoutSeconds ?? null, natives: definition.natives?.(ctx) ?? {} });

  const owner = ownedProcesses({ timeoutMs: 120000 });
  const watcher = watchProcesses({ subsDir: dirs.subs, subscribersPath, relayBin, killAfterMs: definition.killAfterMs ?? null });
  /** @type {any} */
  let session = null, terminal = null, failure = null;
  try {
    session = await module.prepare({ ...ctx, harnessBin, settings, owner, log, definition });
    writeFileSync(join(root, 'probe.json'), `${JSON.stringify({ schema: 1, harness, probe, marker, version: session.version, sessionMode: mode,
      platform: process.platform, relay: { checkout, ...identity }, tool, node: { path: node, version: spawnSync(node, ['--version'], { encoding: 'utf8' }).stdout.trim() },
      network: 'loopback-only', started: new Date().toISOString(), expect: expect(ctx) }, null, 2)}\n`, { mode: 0o600 });
    log(`probe ${harness} ${probe} ${mode} marker ${marker} version ${session.version} relay ${identity.commit}${identity.dirty ? ' (dirty)' : ''}`);
    if (print) {
      await PRINT_DRIVERS[/** @type {keyof typeof PRINT_DRIVERS} */ (harness)]({ executable: session.executable, args: [...session.printArgs, ...print.args], env: session.env, cwd: dirs.work, root, owner, log, turns: print.turns(ctx) });
    } else {
      terminal = privateTmux({ root, label: `relay-probe-${probe}`, owner, log });
      await terminal.start(session.command, dirs.work);
      await definition.flow({ ...ctx, terminal, session, log, has: (/** @type {string} */ text) => async () => (await terminal.pane()).includes(text),
        seen: (/** @type {RegExp} */ pattern) => () => readdirSync(dirs.subs).some((file) => pattern.test(file)),
        mentions: (/** @type {string} */ text) => () => readdirSync(dirs.subs).some((file) => readFileSync(join(dirs.subs, file), 'utf8').includes(text)) });
      await terminal.waitFor('session exit', async () => !(await terminal.alive()), 90000);
    }
  } catch (error) {
    failure = error;
    log(`failed: ${error instanceof Error ? error.message : error}`);
  } finally {
    if (terminal) { await terminal.snapshot('final').catch(() => {}); terminal.close(); }
    await delay(2000);
    const { lifetimes, kills } = await watcher.stop();
    await session?.stop?.().catch((/** @type {unknown} */ error) => log(`model stop: ${error instanceof Error ? error.message : error}`));
    writeFileSync(join(root, 'lifetimes.json'), `${JSON.stringify(lifetimes, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(join(root, 'kills.json'), `${JSON.stringify(kills, null, 2)}\n`, { mode: 0o600 });
    const programs = [SUB, STUB, relayBin, join(dirs.bin, 'relay-probe-sub'), join(dirs.bin, 'relay-probe-quick')];
    const survivors = scanProcesses((argv) => ownedByRun(argv, { root, programs })).map(({ pid, argv }) => ({ pid, argv: argv.slice(0, 6) }));
    writeFileSync(join(root, 'survivors.json'), `${JSON.stringify(survivors, null, 2)}\n`, { mode: 0o600 });
    // Reap while any survivor still runs, so relay's own recovery reports it; only then end the run's leftovers.
    const cleanupFile = join(dirs.cfg, 'reap.json');
    writeFileSync(cleanupFile, '{"schema":3,"searchPath":[],"subscribers":[]}\n', { mode: 0o600 });
    const reap = spawnSync(node, [relayBin, 'reap', '--outer-ms', '10000', '--subscribers', cleanupFile], { encoding: 'utf8', timeout: 15000,
      env: { PATH: [dirname(node), '/usr/bin', '/bin'].join(delimiter), HOME: join(root, 'home'), RELAY_STATE_DIR: dirs.state } });
    writeFileSync(join(root, 'reap.json'), `${JSON.stringify({ status: reap.status, stdout: reap.stdout, stderr: reap.stderr }, null, 2)}\n`, { mode: 0o600 });
    // Rescan before signalling, and end only processes that still run the same argv: a recorded pid may
    // have exited and been reused while reap ran.
    const same = new Map(survivors.map(({ pid, argv }) => [pid, JSON.stringify(argv)]));
    for (const { pid, argv } of scanProcesses((argv) => ownedByRun(argv, { root, programs }))) {
      if (same.get(pid) === JSON.stringify(argv.slice(0, 6))) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
    owner.close();
  }
  if (failure) throw failure;
  const verdict = judgeRun(loadRun(root));
  writeFileSync(join(root, 'verdict.json'), `${JSON.stringify(verdict, null, 2)}\n`, { mode: 0o600 });
  return verdict;
}

/** @param {any} verdict */
export function formatVerdict(verdict) {
  return [`${verdict.harness} ${verdict.version} ${verdict.probe} marker=${verdict.marker} relay=${verdict.relayCommit}${verdict.dirty ? '+dirty' : ''}: ${verdict.passed ? 'PASS' : 'FAIL'}`,
    ...verdict.checks.map((/** @type {any} */ check) => `  ${check.status.padEnd(7)} ${check.name}: ${check.detail}`)].join('\n');
}

async function main(argv) {
  const [command, ...rest] = argv;
  /** @type {Record<string, string>} */
  const options = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) { options[rest[i].slice(2)] = rest[i + 1] ?? fail(`${rest[i]} needs a value`); i++; } else positional.push(rest[i]);
  }
  if (command === 'list') {
    for (const [harness, load] of Object.entries(HARNESSES)) {
      const probes = (await load()).PROBES;
      console.log(`${harness}: ${Object.keys(probes).join(', ')}; print mode: ${Object.keys(probes).filter((name) => probes[name].print).join(', ') || 'none'}`);
    }
    return 0;
  }
  if (command === 'run') {
    const { harness, probe, output, relay, mode } = options;
    if (!harness || !probe || !output) fail('run needs --harness, --probe and --output');
    const verdict = await runProbe({ harness, probe, output, mode, relay, harnessBin: options['harness-bin'] });
    console.log(formatVerdict(verdict));
    return verdict.passed ? 0 : 1;
  }
  if (command === 'verdict') {
    if (!positional.length) fail('verdict needs at least one run directory');
    let passed = true;
    for (const dir of positional) {
      const verdict = judgeRun(loadRun(resolve(dir)));
      console.log(formatVerdict(verdict));
      passed &&= verdict.passed;
    }
    return passed ? 0 : 1;
  }
  fail('usage: probes/cli.mjs run|verdict|list (see the header)');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { console.error(`probes: ${error.message}`); process.exitCode = 2; });
}
