#!/usr/bin/env node
// @ts-check
import { realpathSync, readFileSync, constants, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { relayError } from '../src/protocol.js';
import { HARNESSES, isHarnessName } from '../src/harnesses.js';
import { commandAt, commandFor, stripGlobals, resolveMode, helpText, rootHelp } from '../src/commands.js';
import { paths } from '../src/bus/paths.js';
// Each command loads its own modules when it runs: `relay hook` is on every relayed tool call, so
// its startup pays only for the dispatch path (tests/startup.test.js).
/** @type {(...args: Parameters<typeof import('../src/dispatch.js').dispatchHook>) => ReturnType<typeof import('../src/dispatch.js').dispatchHook>} */
const dispatchHook = async (...args) => (await import('../src/dispatch.js')).dispatchHook(...args);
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
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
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
  if (!isHarnessName(name)) throw usage(`--harness must be one of ${HARNESSES.join(', ')}, got ${JSON.stringify(name)}`);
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
/**
 * @param {string[]} rawArgs
 * @param {import('../src/cli/install.js').InstallDeps & {
 * env?: NodeJS.ProcessEnv, list?: () => ReturnType<typeof import('../src/bus/transaction.js').listAgents>,
 * whoami?: () => Promise<import('../src/types.js').WhoamiResult>, reap?: typeof import('../src/dispatch.js').reconcile,
 * hook?: typeof dispatchHook, stdin?: typeof process.stdin, stdout?: typeof process.stdout, stderr?: typeof process.stderr
 * }} [options]
 */
export async function main(rawArgs, { env = process.env,
  list = async () => (await import('../src/bus/transaction.js')).listAgents({ paths: paths(env) }),
  whoami = async () => (await import('../src/identity/whoami.js')).whoami({ env }),
  reap = async (request) => (await import('../src/dispatch.js')).reconcile(request, { env, paths: paths(env) }),
  hook = dispatchHook, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr,
  harnessVersion, relayCommit } = {}) {
  const out = (/** @type {string} */ text) => emit(stdout, text);
  const err = (/** @type {string} */ text) => emit(stderr, text);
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
    if (cmdName === 'broadcast' && !(rest.length === 1 && hasHelp(rest))) throw usage('broadcast needs a subcommand');
    if (cmdName === 'quiet-host' && !(rest.length === 1 && hasHelp(rest))) throw usage('quiet-host needs a subcommand');
    if (cmdName === 'peer' && !(rest.length === 1 && hasHelp(rest))) throw usage('peer requires one of open, join, send, wait, show, close');
    if (hasHelp(rest)) { await emit(stdout, helpText(cmd)); return 0; }

    // Protocol rows (hook, ask) print only the harness reply, so RELAY_FORMAT does not apply:
    // reading it would turn a bad value into an exit-2 usage error, which blocks the tool.
    const resolved = cmd.protocol ? { mode: flagMode ?? /** @type {const} */ ('pretty'), silent: false } : resolveMode(flagMode, env, cmd, usage);
    mode = resolved.mode;
    const { silent } = resolved;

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
      const r = await hook({ ...request, input: stdin }, launched === null ? { env } : { env, launched });
      await emit(stdout, r.stdout); await emit(stderr, r.stderr);
      return r.exitCode;
    }
    const output = { mode, silent, out, err, width: stdout.columns || 100, color: Boolean(stdout.isTTY && !env.NO_COLOR) };
    if (cmdName === 'whoami') return await (await import('../src/cli/registry.js')).showIdentity(rest, output, whoami);
    if (cmdName === 'list') return await (await import('../src/cli/registry.js')).list(rest, output, list);
    if (cmdName === 'reap') return await (await import('../src/cli/registry.js')).reap(parse(rest, { harness: false }), output, reap);
    if (cmdName === 'serve') return await (await import('../src/cli/service.js')).serve(rest, env);
    if (cmdName === 'ask') return await (await import('../src/cli/service.js')).ask(rest, output, env, stdin);
    if (cmdName === 'addressed-context') {
      flags(rest, cmd);
      const { runAddressedContext } = await import('../src/cli/addressed/index.js');
      const result = await runAddressedContext(stdin, env);
      await out(`${JSON.stringify(result.reply)}\n`);
      if (result.diagnostic) await err(`ADDRESSED_LOOKUP_FAILED: ${result.diagnostic}\n`);
      return 0;
    }
    if (cmdName === 'addressed-stop') {
      const f = flags(rest, cmd);
      const { runAddressedStop } = await import('../src/cli/addressed/index.js');
      const result = await runAddressedStop(stdin, env, { broadcasts: Boolean(f['--include-broadcasts']), notices: Boolean(f['--include-notices']) });
      await out(`${JSON.stringify(result.reply)}\n`);
      if (result.diagnostic) await err(`ADDRESSED_LOOKUP_FAILED: ${result.diagnostic}\n`);
      return 0;
    }
    if (cmd.path.length === 2) {
      const args = /** @type {string[]} */ ([]), f = flags(rest, cmd, args);
      const [family, action] = cmd.path;
      if (family === 'inbox') return await (await import('../src/cli/desk.js')).cliInbox(action, args, f, output, env);
      if (family === 'addressed') return await (await import('../src/cli/addressed/index.js')).cliAddressed(action, args, f, output, env, whoami, stdin);
      if (family === 'broadcast') return await (await import('../src/cli/broadcast.js')).cliBroadcast(action, args, f, output, env, whoami, stdin);
      if (family === 'quiet-host') return await (await import('../src/cli/quiet-host.js')).cliQuietHost(action, args, f, output, env, whoami, stdin);
      if (family === 'peer') return await (await import('../src/cli/peer.js')).cliPeer(action, args, f, output, env, whoami, stdin);
    }
    if (cmdName === 'presence') return await (await import('../src/cli/desk.js')).cliPresence(rest, output, env);
    if (cmdName === 'model') return await (await import('../src/cli/model.js')).model(flags(rest, cmd), output, env);
    if (cmdName === 'install') return await (await import('../src/cli/install.js')).install(flags(rest, cmd), output, env, { harnessVersion, relayCommit });
    if (cmdName === 'pairs') return await (await import('../src/cli/install.js')).pairs(flags(rest, cmd), output);
    if (cmdName === 'rollback') return await (await import('../src/cli/install.js')).rollback(flags(rest, cmd));
    throw usage(`unknown command "${cmd.path[0]}"`);
  } catch (caught) { const error = /** @type {import('../src/types.js').Failure} */ (caught);
    if (error.code === 'USAGE') { await emit(stderr, `relay: ${error.message}\n`); return 2; }
    const identity = cmdName === 'whoami' ? await import('../src/cli/registry.js') : null;
    const human = identity?.printable ?? (/** @type {(text: string) => string} */ (text => text));
    const kind = `${cmdName ?? 'relay'}_failed`, detail = error.code ? `${human(String(error.code))}: ${human(error.message)}` : 'relay operation failed';
    if (identity && mode === 'json') await out(`${JSON.stringify(identity.identityFailure(error))}\n`);
    const conflict = error.entry && cmdName !== 'hook' ? await import('../src/cli/session.js') : null;
    const entry = conflict?.winningEntry(error);
    if (mode === 'json') await err(`${JSON.stringify({ error: { kind, detail, ...(entry ? { entry } : {}) } })}\n`);
    else {
      await err(`relay: ${detail}\n`);
      if (entry && conflict) await err(conflict.formatWinningAnswer(entry));
    }
    return 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(await main(process.argv.slice(2)));
