#!/usr/bin/env node
// @ts-check
import { realpathSync, readFileSync, existsSync, statSync, accessSync, constants, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { relayError } from '../src/protocol.js';
import { HARNESSES, HOOK_HARNESSES, commandAt, commandFor, stripGlobals, resolveMode, helpText, rootHelp } from '../src/commands.js';
import { paths } from '../src/bus/paths.js';
// Each command loads its own modules when it runs: `relay hook` is on every relayed tool call, so
// its startup pays only for the dispatch path (test/startup.test.js).
/** @type {(...args: Parameters<typeof import('../src/bus/transaction.js').listAgents>) => ReturnType<typeof import('../src/bus/transaction.js').listAgents>} */
const listAgents = async (...args) => (await import('../src/bus/transaction.js')).listAgents(...args);
/** @type {(...args: Parameters<typeof import('../src/dispatch.js').dispatchHook>) => ReturnType<typeof import('../src/dispatch.js').dispatchHook>} */
const dispatchHook = async (...args) => (await import('../src/dispatch.js')).dispatchHook(...args);
/** @type {(...args: Parameters<typeof import('../src/dispatch.js').reconcile>) => ReturnType<typeof import('../src/dispatch.js').reconcile>} */
const reconcile = async (...args) => (await import('../src/dispatch.js')).reconcile(...args);
// A bounded raw look at the named subscriber file (at most 64 KiB, JSON only): does any subscriber
// admit this harness? It decides only whether to start the supervisor early; the dispatch still
// loads and validates the file itself.
/** @param {string} file @param {string} harness */
function mayNeedSupervisor(file, harness) {
  const limit = 64 * 1024;
  let fd = null;
  try {
    // Non-blocking and no symlink: a FIFO, device or link at the path is never read here.
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    if (!fstatSync(fd).isFile()) return false;
    const buffer = Buffer.alloc(limit + 1), size = readSync(fd, buffer, 0, limit + 1, 0);
    if (size > limit) return false;
    const config = JSON.parse(buffer.subarray(0, size).toString('utf8'));
    return Array.isArray(config?.subscribers) && config.subscribers.some((/** @type {any} */ s) => s && typeof s === 'object'
      && (s.harnesses === undefined || s.harnesses === null || (Array.isArray(s.harnesses) && s.harnesses.includes(harness))));
  } catch { return false; }
  finally { if (fd !== null) closeSync(fd); }
}
// The harness and native event a hook invocation names, when it names a retry-escaping Stop.
/** @param {string[]} args @returns {{harness: string, nativeEvent: string}|null} */
function stopNamed(args) {
  const at = args.indexOf('--harness'), harness = at >= 0 ? args[at + 1] : undefined, nativeEvent = args[args.length - 1];
  if (!['claude-code', 'codex'].includes(String(harness)) || !['Stop', 'SubagentStop'].includes(nativeEvent)) return null;
  return { harness: /** @type {string} */ (harness), nativeEvent };
}
/** @param {string} stateDir */
const socketPathOf = async (stateDir) => (await import('../src/serve/serve.js')).servePaths(stateDir).socketPath;

const { version, engines } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
/** @param {string} message */
const usage = (message) => relayError('USAGE', message);
/** @param {string[]} args */
const hasHelp = (args) => args.includes('--help') || args.includes('-h');

// Strict flag parsing: --harness NAME (hook only), --outer-ms N, --subscribers FILE, then exactly one EVENT for hook.
// Order rules are unchanged; names and values are now checked against the declared table.
/** @param {string[]} args @param {{harness: boolean}} options @returns {{harness?: string, nativeEvent?: string, outerMs?: number, subscribersPath?: string}} */
function parse(args, { harness }) {
  /** @param {string} value */
  const readOuter = (value) => {
    if (!/^[1-9][0-9]*$/.test(value ?? '')) throw usage('--outer-ms must be a positive integer');
    return Number(value);
  };
  if (!harness) {
    if (args.length === 0) return {};
    if (args.length !== 2 || args[0] !== '--outer-ms') throw usage('reap takes only --outer-ms N');
    return { outerMs: readOuter(args[1]) };
  }
  const [flag, name, ...tail] = args, nativeEvent = tail.at(-1), options = tail.slice(0, -1);
  if (flag !== '--harness' || !name || name.startsWith('--')) throw usage('hook requires --harness NAME first');
  if (!HOOK_HARNESSES.includes(name)) throw usage(`--harness must be one of ${HOOK_HARNESSES.join(', ')}, got ${JSON.stringify(name)}`);
  const order = () => usage('hook requires [--outer-ms N] [--subscribers FILE] then exactly one EVENT');
  if (!nativeEvent || nativeEvent.startsWith('--')) throw order();
  /** @type {{harness: string, nativeEvent: string, outerMs?: number, subscribersPath?: string}} */
  const request = { harness: name, nativeEvent };
  let i = 0;
  if (options[i] === '--outer-ms') { request.outerMs = readOuter(options[i + 1]); i += 2; }
  if (options[i] === '--subscribers') {
    const file = options[i + 1];
    if (!file || !isAbsolute(file)) throw usage('--subscribers requires an absolute path');
    request.subscribersPath = file; i += 2;
  }
  if (i !== options.length) throw order();
  return request;
}
// Every write is awaited so the reply is flushed before the explicit exit below; pipes are
// asynchronous on Darwin, and a pending filesystem operation would otherwise keep the
// process alive past the harness's outer timeout.
/** @param {import("node:stream").Writable} stream @param {string} text @returns {Promise<void>} */
const emit = (stream, text) => new Promise((resolve) => (text ? stream.write(text, () => resolve()) : resolve()));
// Keyed flags in any order; inbox commands also collect their positional arguments.
/** @param {string[]} args @param {import("../src/types.js").Command} cmd @param {string[]} [positional] @returns {Record<string, string> & {"--apply"?: true, "--decline"?: true}} */
function flags(args, cmd, positional) {
  const opts = cmd.options ?? [];
  /** @type {Record<string, string|true>} */
  const out = {};
  /** @type {Record<string, string[]>} */
  const repeated = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (positional && !key.startsWith('-')) { positional.push(key); continue; }
    const opt = key.startsWith('--') ? opts.find((o) => o.names.includes(key)) : null;
    if (!opt || (Object.hasOwn(out, key) && !opt.repeatable)) throw usage(`invalid or repeated ${cmd.path.join(' ')} flag "${key}"`);
    if (opt.value === 'none') { out[key] = true; continue; }
    const value = args[++i];
    if (!value || value.startsWith('--')) throw usage(`${key} requires a value`);
    if (opt.values && !opt.values.includes(value)) throw usage(`${key} must be one of ${opt.values.join(', ')}, got ${JSON.stringify(value)}`);
    if (opt.repeatable) (repeated[key] ??= []).push(value);
    else out[key] = value;
  }
  // A repeatable option's values arrive as an array, in the order given.
  return /** @type {Record<string, string> & {"--apply"?: true, "--decline"?: true}} */ ({ ...out, ...repeated });
}
// The node an installed hook command runs, named by the operator: written as given, never
// resolved, so a stable shim stays a shim.
/** @param {string} path @param {string} harness */
function explicitNode(path, harness) {
  if (harness === 'opencode') throw usage('--node exists only for claude-code and codex');
  if (!isAbsolute(path)) throw usage(`--node must be an absolute path, got ${JSON.stringify(path)}`);
  let file;
  try { file = statSync(path, { throwIfNoEntry: false }); } catch (caught) { const error = /** @type {import('../src/types.js').Failure} */ (caught); throw usage(`--node ${path} cannot be inspected: ${error.code}`); }
  const notExecutable = () => usage(`--node ${path} is not an executable file`);
  if (!file) throw usage(`--node ${path} does not exist`);
  if (!file.isFile()) throw notExecutable();
  try { accessSync(path, constants.X_OK); } catch { throw notExecutable(); }
  // It runs relay in every hook, so it must meet relay's own engines floor: a hook that cannot
  // start under it fails silently, the very failure --node exists to avoid.
  let reported;
  try { reported = execFileSync(path, ['--version'], { encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL', stdio: 'pipe' }).trim(); }
  catch (caught) { const error = /** @type {import('../src/types.js').Failure} */ (caught); throw usage(`--node ${path} --version failed: ${error.code ?? error.signal ?? `exit ${error.status}`}`); }
  const major = /^v(\d+)\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.exec(reported)?.[1], floor = Number((/** @type {RegExpExecArray} */ (/^>=(\d+)$/.exec(engines.node)))[1]);
  if (!major) throw usage(`--node ${path} does not report a Node version: ${JSON.stringify(reported.split('\n', 1)[0])}`);
  if (Number(major) < floor) throw usage(`--node ${path} is Node ${reported}; relay needs ${engines.node}`);
  return path;
}
// The installed harness's version, as its --version prints it ("2.1.322 (Claude Code)", "codex-cli 0.167.2").
/** @param {string} harness */
function harnessVersionOf(harness) {
  const command = harness === 'claude-code' ? 'claude' : harness;
  let text;
  try { text = execFileSync(command, ['--version'], { encoding: 'utf8', timeout: 10000, stdio: 'pipe' }); }
  catch (error) { throw relayError('HARNESS_UNAVAILABLE', `cannot read the installed ${harness} version`, error); }
  const version = text.trim().split(/\s+/).find((word) => /^\d+\.\d+\.\d+/.test(word));
  if (!version) throw relayError('HARNESS_UNAVAILABLE', `${command} --version printed no version: ${JSON.stringify(text.trim().split('\n', 1)[0])}`);
  return version;
}
/** @param {string} relayBin */
const installedCommit = async (relayBin) => (await import('../src/install/pair.js')).relayCommitOf(relayBin);
/** @param {string[]} rawArgs */
export async function main(rawArgs, { list = listAgents, whoami = async () => (await import('../src/identity/whoami.js')).whoami(), reap = reconcile, hook = dispatchHook, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr,
  harnessVersion = harnessVersionOf, relayCommit = installedCommit, env = process.env } = {}) {
  /** @type {import('../src/commands.js').OutputMode} */
  let mode = 'pretty';
  let cmdName = null;
  try {
    const { argv, mode: flagMode } = stripGlobals(rawArgs, usage);

    if (argv.length === 1 && (argv[0] === '-V' || argv[0] === '--version')) { await emit(stdout, `relay ${version}\n`); return 0; }

    if (argv.length === 0) { await emit(stderr, `relay: a command is required\nRun 'relay --help' for help.\n`); return 2; }

    if (argv[0] === 'help') {
      const rest = argv.slice(1);
      if (rest.length === 0) { await emit(stdout, rootHelp()); return 0; }
      const target = commandAt(...rest);
      if (!target) { await emit(stderr, `relay: unknown command "${rest.join(' ')}"\nRun 'relay --help' for help.\n`); return 2; }
      await emit(stdout, helpText(target)); return 0;
    }

    const routed = commandFor(argv);
    if (!routed) {
      // --help/-h is only the root invocation when it IS the command position; an unknown
      // command word is never rescued by a --help that happens to follow it (`bogus --help`
      // is still an unknown command, not root help).
      if (argv[0] === '--help' || argv[0] === '-h') { await emit(stdout, rootHelp()); return 0; }
      await emit(stderr, `relay: unknown command "${argv[0]}"\nRun 'relay --help' for help.\n`);
      return 2;
    }
    const { cmd, rest } = routed;
    cmdName = cmd.path.join('-');
    if (cmdName === 'inbox' && !(rest.length === 1 && hasHelp(rest))) throw usage('inbox requires one of list, ask, take, show, answer, defer, withdraw');
    if (cmdName === 'addressed' && !(rest.length === 1 && hasHelp(rest))) throw usage('addressed needs a subcommand');
    if (cmdName === 'peer' && !(rest.length === 1 && hasHelp(rest))) throw usage('peer requires one of open, join, send, wait, show, close');
    if (hasHelp(rest)) { await emit(stdout, helpText(cmd)); return 0; }

    // Protocol rows (hook, ask) print only the harness reply, so RELAY_FORMAT does not apply:
    // reading it would turn a bad value into an exit-2 usage error, which blocks the tool.
    const resolved = cmd.protocol ? { mode: flagMode ?? /** @type {const} */ ('pretty'), silent: false } : resolveMode(flagMode, process.env, cmd, usage);
    mode = resolved.mode;
    const { silent } = resolved;

    if (cmdName === 'whoami') {
      if (rest.length !== 0) throw usage('whoami takes no arguments');
      const result = await whoami();
      if (mode === 'json') await emit(stdout, `${JSON.stringify(result)}\n`);
      else {
        const { printable } = await import('../src/identity/whoami.js');
        const line = result.status === 'resolved'
          ? `resolved ${printable(result.agent.id)} (${printable(result.harness)}, ${printable(result.agent.project)})`
          : result.status === 'outside' ? 'outside'
            : `unresolved ${printable(result.harness)} ${printable(result.code)}: ${printable(result.message)}`;
        await emit(stdout, `${line}\n`);
      }
      return 0;
    }
    if (cmd.path[0] === 'list') {
      if (rest.length !== 0) throw usage('list takes no arguments');
      const r = await list();
      if (silent) return 0;
      if (mode === 'json') await emit(stdout, `${JSON.stringify(r)}\n`);
      else {
        const agents = Object.values(r.snapshot?.agents ?? {});
        const { presentRows } = await import('../src/cli/pretty.js');
        await emit(stdout, presentRows(agents.map(a => [
          { label: 'session', text: a.id },
          { label: 'harness', text: a.harness, harness: a.harness },
          { label: 'state', text: a.state },
          { label: 'scope', text: a.scope },
          { label: 'root session', text: a.root ? `root=${a.root}` : '' },
        ]), { width: stdout.columns || 100, color: Boolean(stdout.isTTY && !process.env.NO_COLOR) }));
      }
      return 0;
    }
    if (cmd.path[0] === 'reap') {
      let reaped;
      try { reaped = await reap(parse(rest, { harness: false })); }
      catch (error) { await emit(stderr, (/** @type {any} */ (error)?.recovery ?? []).map((/** @type {string} */ l) => `${l}\n`).join('')); throw error; }
      const { result, diagnostics } = reaped;
      if (!silent) {
        if (mode === 'json') await emit(stdout, `${JSON.stringify({ reaped: result.reaped.length })}\n`);
        else await emit(stdout, `Reaped ${result.reaped.length} agent(s).\n`);
      }
      await emit(stderr, [...result.diagnostics.map((d) => `${d.code}: ${d.message}`), ...diagnostics].map((l) => `${l}\n`).join(''));
      return result.diagnostics.some((d) => ['LOCK_CLEANUP_FAILED', 'LOCK_OWNERSHIP_LOST'].includes(d.code)) ? 1 : 0;
    }
    if (cmd.path[0] === 'hook') {
      // Protocol row: stdout is the harness reply, the exit code is the guard's. Untouched
      // beyond reading its option names from the table above.
      /** @type {{harness: string, nativeEvent: string, outerMs?: number, subscribersPath?: string}} */
      let request;
      try { request = /** @type {any} */ (parse(rest, { harness: true })); }
      catch (caught) {
        // A malformed invocation that still names a retry-escaping Stop answers by the Stop rule, so a
        // broken hook line cannot keep a session from stopping on its native retry.
        const named = stopNamed(rest);
        if (named === null) throw caught;
        const r = await (await import('../src/dispatch.js')).stopUsageReply({ ...named, input: stdin, error: /** @type {any} */ (caught) });
        await emit(stdout, r.stdout); await emit(stderr, r.stderr);
        return r.exitCode;
      }
      // Start the supervisor before loading the dispatch modules when a subscriber could need it, so
      // the two startups overlap; the dispatch adopts it or releases it unused (plan amendment 1).
      const launched = request.subscribersPath && mayNeedSupervisor(request.subscribersPath, request.harness)
        ? (await import('../src/supervisor-launch.js')).launchSupervisor({ deadlineMs: Math.min(request.outerMs ?? 60000, 60000) }) : null;
      const r = await hook({ ...request, input: stdin }, launched === null ? {} : { launched });
      await emit(stdout, r.stdout); await emit(stderr, r.stderr);
      return r.exitCode;
    }
    if (cmdName === 'serve') {
      if (rest.length) throw usage('serve takes no arguments');
      const controller = new AbortController(), stop = () => controller.abort();
      process.once('SIGTERM', stop); process.once('SIGINT', stop);
      try { await (await import('../src/serve/serve.js')).runServe({ signal: controller.signal }); }
      finally { process.off('SIGTERM', stop); process.off('SIGINT', stop); }
      return 0;
    }
    if (cmdName === 'ask') {
      const [flag, harness, ...tail] = rest;
      if (flag !== '--harness' || !harness || harness.startsWith('-')) throw usage('ask requires --harness NAME first');
      if (!HARNESSES.includes(harness)) throw usage(`--harness must be one of ${HARNESSES.join(', ')}, got ${JSON.stringify(harness)}`);
      if (harness !== 'claude-code') throw usage('the ask route exists only for claude-code');
      const handback = tail[0] === '--handback';
      if (handback) tail.shift();
      if (tail.length !== 1 || !['PreToolUse', 'PostToolUse'].includes(tail[0])) throw usage('ask requires [--handback] then exactly one EVENT: PreToolUse or PostToolUse');
      try {
        const r = await (await import('../src/routes/ask.js')).runAsk({ nativeEvent: tail[0], handback, stdin, socketPath: await socketPathOf(paths().stateDir) });
        await emit(stdout, r.stdout); await emit(stderr, r.stderr);
        return r.exitCode;
      } catch (caught) { const error = /** @type {import('../src/types.js').Failure} */ (caught);
        await emit(stderr, `relay ask: ${error?.code ?? 'ERROR'}: ${error?.message ?? String(error)}\n`);
        return 0;
      }
    }
    if (cmd.path[0] === 'inbox') {
      const action = cmd.path[1], args = /** @type {string[]} */ ([]), f = flags(rest, cmd, args);
      if (action === 'list') { if (args.length) throw usage('inbox list takes no arguments'); }
      else if (action === 'ask') { if (!f['--file'] || args.length) throw usage('inbox ask requires only --file PATH'); }
      else {
        if (!args[0]) throw usage(`inbox ${action} needs an id`);
        if (action !== 'answer' && args.length !== 1) throw usage(`inbox ${action} takes only an id`);
        if (f['--decline'] && args.length !== 1) throw usage('--decline takes no values');
      }
      let since;
      if (f['--since'] !== undefined) {
        if (!/^[0-9]+$/.test(f['--since']) || !Number.isSafeInteger(Number(f['--since']))) throw usage('--since must be a nonnegative safe integer');
        since = Number(f['--since']);
      }
      const r = await (await import('../src/cli/desk.js')).runInbox({ action, args, decline: f['--decline'] === true, since, file: f['--file'],
        surface: /** @type {'cli'|'terminal'|undefined} */ (f['--surface']), reason: /** @type {'user'|'asker'|undefined} */ (f['--reason']),
        socketPath: await socketPathOf(paths().stateDir) });
      if (mode === 'json') await emit(stdout, `${JSON.stringify(r.json)}\n`);
      else if (r.rows) {
        const { presentRows } = await import('../src/cli/pretty.js');
        await emit(stdout, presentRows(r.rows, { width: stdout.columns || 100, color: Boolean(stdout.isTTY && !process.env.NO_COLOR) }));
      } else await emit(stdout, r.text);
      return 0;
    }
    if (cmdName === 'addressed-stop') {
      if (rest.length !== 0) throw usage('addressed stop takes no arguments');
      const { runAddressedStop } = await import('../src/cli/addressed-stop.js');
      const result = await runAddressedStop(stdin);
      await emit(stdout, `${JSON.stringify(result.reply)}\n`);
      if (result.diagnostic) await emit(stderr, `ADDRESSED_LOOKUP_FAILED: ${result.diagnostic}\n`);
      return 0;
    }
    if (cmd.path[0] === 'addressed') {
      const args = /** @type {string[]} */ ([]), f = flags(rest, cmd, args);
      const { runAddressed } = await import('../src/cli/addressed.js');
      const { createProcessOps } = await import('../src/bus/proc.js'), { readSnapshot } = await import('../src/bus/transaction.js');
      const registry = paths();
      await runAddressed({ action: cmd.path[1], args, file: f['--file'], revision: f['--revision'], since: f['--since'],
        socketPath: await socketPathOf(registry.stateDir), whoami, processOps: createProcessOps(), stdin,
        readAgents: async () => (await readSnapshot({ paths: registry }))?.agents ?? null,
        write: (value) => emit(stdout, `${JSON.stringify(value, null, mode === 'pretty' && cmd.path[1] !== 'watch' ? 2 : 0)}\n`) });
      return 0;
    }
    if (cmd.path[0] === 'peer') {
      const action = cmd.path[1], args = /** @type {string[]} */ ([]), f = flags(rest, cmd, args);
      if (args.length !== 1) throw usage(`peer ${action} takes exactly one task id`);
      if (action === 'send' && !f['--file']) throw usage('peer send requires --file PATH, or - for standard input');
      const timeoutMs = f['--timeout-ms'];
      if (timeoutMs !== undefined && !/^[1-9][0-9]{0,8}$/.test(timeoutMs)) throw usage('--timeout-ms must be a positive integer below 1000000000');
      const { runPeer } = await import('../src/cli/peer.js'), { createProcessOps } = await import('../src/bus/proc.js'), { readSnapshot } = await import('../src/bus/transaction.js');
      const registry = paths();
      return await runPeer({ action, taskId: args[0], file: f['--file'], id: f['--id'], text: f['--reason'], timeoutMs: timeoutMs === undefined ? undefined : Number(timeoutMs),
        socketPath: await socketPathOf(registry.stateDir), whoami, processOps: createProcessOps(), stdin,
        readAgents: async () => (await readSnapshot({ paths: registry }))?.agents ?? {},
        write: async (r) => emit(stdout, mode === 'json' ? `${JSON.stringify(r.json)}\n` : r.text) });
    }
    if (cmdName === 'presence') {
      if (rest.length > 1 || (rest.length && !['here', 'away'].includes(rest[0]))) throw usage('presence takes only here or away');
      const r = await (await import('../src/cli/desk.js')).runPresence({ mode: rest[0], socketPath: await socketPathOf(paths().stateDir) });
      await emit(stdout, mode === 'json' ? `${JSON.stringify(r.json)}\n` : r.text);
      return 0;
    }
    if (cmd.path[0] === 'install') {
      const f = flags(rest, cmd), harness = f['--harness'];
      if (!harness || !f['--subscribers'] || (f['--apply'] && !f['--artifact'])) throw usage('install requires --harness, --subscribers, and --artifact with --apply');
      const withAsk = f['--with'] === 'ask';
      if (withAsk && harness !== 'claude-code') throw usage('--with ask exists only for claude-code');
      if (harness === 'opencode' && (!f['--config-dir'] || f['--target'])
        || harness !== 'opencode' && (!f['--target'] || f['--config-dir'])) throw usage('install target does not match harness');
      const nodeBin = f['--node'] ? explicitNode(f['--node'], harness) : process.execPath;
      const { loadSubscribersFrom } = await import('../src/subscribers.js');
      const subscribersPath = f['--subscribers'], subscribers = await loadSubscribersFrom(subscribersPath);
      const evidence = f['--evidence'] ? (await import('../src/install/capabilities.js')).parseEvidence(readFileSync(f['--evidence'], 'utf8')) : null;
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
      const store = harness === 'opencode' ? null : await import('../src/qualification/index.js');
      const storeFile = store && store.storePath(harness, env);
      const qualification = f['--qualification'] ? (await import('../src/install/qualification.js')).parseQualification(readFileSync(f['--qualification'], 'utf8')) : null;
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
      if (harness === 'claude-code') artifact = (await import('../src/install/claude-code.js')).planClaudeCode({ ...plan, withAsk, installedVersion });
      else if (harness === 'codex') artifact = (await import('../src/install/codex.js')).planCodex(plan);
      else { const dir = f['--config-dir'], read = (/** @type {string} */ name) => { const path = join(dir, name); return existsSync(path) ? readFileSync(path, 'utf8') : null; }; artifact = (await import('../src/install/opencode.js')).planOpenCode({ configDir: dir, json: read('opencode.json'), jsonc: read('opencode.jsonc'), relayPlugin: fileURLToPath(new URL('../integrations/opencode/plugin.js', import.meta.url)), subscribers }); }
      if (f['--apply']) {
        (await import('../src/install/atomic.js')).applyArtifact(f['--artifact'], artifact);
        // Each target the cutover changed, with its retained artifact and the recovery command a
        // drift alarm points to (relay keeps no other install record).
        if (store && storeFile && artifact.changes.length) {
          const { recoveryCommand } = await import('../src/install/pair.js'), path = resolve(f['--artifact']), at = new Date().toISOString();
          const cutovers = artifact.changes.map((change) => ({ target: change.path, artifact: path, at,
            recoveryCommand: recoveryCommand({ harness, before: change.before, nodeBin, relayBin, artifact: path }) }));
          // The settings are already written: an unrecorded cutover leaves this error as its only
          // record besides the artifact, so it carries what the store would have held.
          try { await store.recordCutovers(storeFile, harness, cutovers); }
          catch (caught) {
            const cause = /** @type {import('../src/types.js').Failure} */ (caught);
            throw relayError('CUTOVER_UNRECORDED', `the cutover was applied (artifact ${path}), but its record could not be written to the contract store ${storeFile}`
              + ` (${cause.code ?? 'error'}: ${cause.message}). Keep the artifact: no other record of this cutover exists, and a drift alarm will report none for its targets.`
              + ` Undo it with: ${cutovers.map((c) => `${c.recoveryCommand} (target ${c.target})`).join('; ')}`, cause);
          }
        }
      }
      // After the apply, so a failure still leaves one error envelope alone on stderr.
      if (harness !== 'opencode') {
        const { versionWarnings } = await import('../src/install/hooks.js');
        await emit(stderr, [...carried, ...versionWarnings({ nodeBin, relayBin })].map((w) => `relay: warning: ${w}\n`).join(''));
      }
      if (!silent) {
        if (mode === 'json') await emit(stdout, `${JSON.stringify(artifact)}\n`);
        else await emit(stdout, `harness=${artifact.harness} changes=${artifact.changes.length}\n`);
      }
      return 0;
    }
    if (cmd.path[0] === 'pairs') {
      const f = flags(rest, cmd);
      if (!f['--harness'] || !f['--target'] || Object.keys(f).length !== 2) throw usage('pairs requires --harness and --target');
      const { relayPairs, pairDigests } = await import('../src/install/pair.js');
      const pairs = relayPairs({ harness: f['--harness'], text: readFileSync(f['--target'], 'utf8') }).map((pair) => pairDigests(pair));
      if (mode === 'json') await emit(stdout, `${JSON.stringify(pairs)}\n`);
      else await emit(stdout, pairs.map((p) => `${p.events.join(',')}\n  node=${p.node ?? '-'} ${p.nodeDigest ?? ''}\n  relay=${p.relay} ${p.binaryDigest}\n  subscribers=${p.subscribers ?? '-'} ${p.configDigest ?? ''}\n`).join(''));
      return 0;
    }
    if (cmd.path[0] === 'rollback') {
      const f = flags(rest, cmd); if (!f['--artifact'] || Object.keys(f).length !== 1) throw usage('rollback requires only --artifact FILE');
      const text = readFileSync(f['--artifact'], 'utf8');
      let artifact;
      try { artifact = JSON.parse(text); }
      catch (cause) { throw relayError('INVALID_ARTIFACT', `invalid artifact: ${f['--artifact']} is not valid JSON`, cause); }
      (await import('../src/install/atomic.js')).rollbackArtifact(artifact);
      return 0; // output = "none": nothing on success in any mode
    }
    if (cmd.path[0] === 'model') {
      const f = flags(rest, cmd);
      if (!['codex', 'agy'].includes(f['--harness']) || Object.keys(f).length !== 1) throw usage('model requires --harness codex or agy');
      const result = f['--harness'] === 'codex'
        ? (await import('../src/adapters/codex-model.js')).resolveCodexModel()
        : await (await import('../src/adapters/agy-model.js')).resolveAgyModel();
      const { renderAnswer } = await import('../src/model-identity.js');
      const rendered = renderAnswer(result, mode);
      await emit(stdout, rendered.stdout);
      await emit(stderr, rendered.stderr);
      return 0;
    }
    throw usage(`unknown command "${cmd.path[0]}"`);
  } catch (caught) { const error = /** @type {import('../src/types.js').Failure} */ (caught);
    if (error.code === 'USAGE') { await emit(stderr, `relay: ${error.message}\n`); return 2; }
    const human = cmdName === 'whoami' ? (await import('../src/identity/whoami.js')).printable : (/** @type {(text: string) => string} */ (text => text));
    const kind = `${cmdName ?? 'relay'}_failed`, detail = error.code ? `${human(String(error.code))}: ${human(error.message)}` : 'relay operation failed';
    if (cmdName === 'whoami' && mode === 'json') {
      const failure = /** @type {Error & import('../src/types.js').NativeEvidence & {code:string}} */ (error);
      await emit(stdout, `${JSON.stringify({ schema: 1, status: 'failed', code: failure.code, message: human(failure.message),
        native: failure.native, nativeSource: failure.nativeSource, nativeSession: failure.nativeSession })}\n`);
    }
    const entry = (/** @type {unknown[]} */ (['ALREADY_ANSWERED', 'ANSWERED'])).includes(error.code) && error.entry?.answer ? error.entry : null;
    if (mode === 'json') await emit(stderr, `${JSON.stringify({ error: { kind, detail, ...(entry ? { entry } : {}) } })}\n`);
    else {
      await emit(stderr, `relay: ${detail}\n`);
      if (entry) {
        const answer = (/** @type {import("../src/types.js").AnswerMessage} */ (entry.answer)).body, values = /** @type {Record<string, unknown>} */ ({});
        for (const item of entry.question.body.items) {
          const value = answer.values[item.id];
          if (value) values[item.id] = value.type === 'choice' ? value.optionIds.map((id) => (/** @type {import("../src/types.js").Option} */ (item.options.find((option) => option.id === id))).label)
            : value.type === 'boolean' ? value.value : value.text;
        }
        const at = (/** @type {import("../src/types.js").LogRow} */ (entry.log.find((row) => row.cause === 'answer'))).at;
        await emit(stderr, `Winning answer from ${answer.surface} saved at ${new Date(at).toISOString()}: ${answer.outcome} ${JSON.stringify(values)}\n`);
      }
    }
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(await main(process.argv.slice(2)));
