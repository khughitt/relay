// @ts-check
// The declared surface. bin/relay.js keeps its strict, order-sensitive hook parser (the
// harness protocol depends on it) but takes option names, value sets, and help from here.
import { HARNESSES } from './harnesses.js';

const broadcastMutation = /** @type {import('./types.js').Flag[]} */ ([
  { names: ['--revision'], value: 'int', required: true }, { names: ['--operation-id'], value: 'string' },
]);
const broadcastId = /** @type {import('./types.js').Argument[]} */ ([{ name: 'id', value: 'string', required: true }]);
/** @param {string} verb @param {string} summary @param {import('./types.js').Flag[]} [options] @returns {import('./types.js').Command} */
const broadcast = (verb, summary, options) => ({ path: ['broadcast',verb], summary, output: 'json',
  ...(verb === 'lookup' ? {} : { args: broadcastId }), ...(options ? {options} : {}) });
export const INSTALL_HARNESSES = ['claude-code', 'codex'];
/** @type {import("./types.js").Command[]} */
export const COMMANDS = [
  { path: ['list'], summary: 'The live-agent registry' },
  { path: ['whoami'], summary: 'The agent session this process belongs to' },
  { path: ['reap'], summary: 'Reconcile the registry against live processes', options: [{ names: ['--outer-ms'], value: 'int' }, { names: ['--subscribers'], value: 'path', required: true }] },
  { path: ['hook'], summary: 'Dispatch one harness hook event to the subscribers and guards', protocol: "harness hook: stdout is the reply, exit code is the guard's",
    args: [{ name: 'event', value: 'string', required: true }],
    options: [{ names: ['--harness'], value: 'enum', values: [...HARNESSES], required: true }, { names: ['--outer-ms'], value: 'int' }, { names: ['--subscribers'], value: 'path', required: true }] },
  { path: ['install'], summary: "Plan, and with --apply write, a harness's hook installation", output: 'json',
    options: [{ names: ['--harness'], value: 'enum', values: INSTALL_HARNESSES, required: true }, { names: ['--subscribers'], value: 'path', required: true }, { names: ['--target'], value: 'path', required: true }, { names: ['--evidence'], value: 'path' }, { names: ['--retire'], value: 'enum', values: ['familiar'] }, { names: ['--with'], value: 'enum', values: ['ask'] }, { names: ['--node'], value: 'path' }, { names: ['--artifact'], value: 'path' }, { names: ['--apply'], value: 'none' },
      { names: ['--qualification'], value: 'path' }, { names: ['--observations'], value: 'path' }, { names: ['--session-mode'], value: 'string' }, { names: ['--event'], value: 'string', repeatable: true }] },
  { path: ['pairs'], summary: 'The node, relay and subscriber file each relay hook entry pins, with their digests', output: 'json',
    options: [{ names: ['--harness'], value: 'enum', values: ['claude-code', 'codex'], required: true }, { names: ['--target'], value: 'path', required: true }] },
  { path: ['rollback'], summary: 'Undo an applied installation from its artifact', output: 'none', options: [{ names: ['--artifact'], value: 'path', required: true }] },
  { path: ['serve'], summary: 'Run the interaction service: inbox, local socket and optional HTTP surface', output: 'none' },
  { path: ['ask'], summary: 'Route one harness question through the inbox', protocol: 'harness hook: stdout is the reply; always exits 0',
    args: [{ name: 'event', value: 'enum', values: ['PreToolUse', 'PostToolUse'], required: true }],
    options: [{ names: ['--harness'], value: 'enum', values: INSTALL_HARNESSES, required: true }, { names: ['--handback'], value: 'none' }] },
  { path: ['inbox'], summary: 'Manage questions and notices in the inbox', output: 'none' },
  { path: ['inbox', 'list'], summary: 'Questions and notices in the inbox', options: [{ names: ['--since'], value: 'int' }] },
  { path: ['inbox', 'ask'], summary: 'Post a detached question from a JSON file', options: [{ names: ['--file'], value: 'path', required: true }] },
  { path: ['inbox', 'take'], summary: 'Receive a detached question answer', args: [{ name: 'id', value: 'string', required: true }] },
  { path: ['inbox', 'show'], summary: 'One inbox entry in full', args: [{ name: 'id', value: 'string', required: true }] },
  { path: ['inbox', 'answer'], summary: 'Answer a pending question from this desk',
    args: [{ name: 'id', value: 'string', required: true }, { name: 'value', value: 'string', required: false, variadic: true }],
    options: [{ names: ['--decline'], value: 'none' }, { names: ['--surface'], value: 'enum', values: ['cli', 'terminal'] }] },
  { path: ['inbox', 'defer'], summary: 'Defer a pending question to the desktop', args: [{ name: 'id', value: 'string', required: true }] },
  { path: ['inbox', 'withdraw'], summary: 'Withdraw a pending question', args: [{ name: 'id', value: 'string', required: true }],
    options: [{ names: ['--reason'], value: 'enum', values: ['user', 'asker'] }] },
  { path: ['broadcast'], summary: 'Send and reconcile local broadcasts', output: 'none' },
  broadcast('open', 'Issue a broadcast from a proposal file', [{ names: ['--file'], value: 'path', required: true }]),
  broadcast('lookup', 'Find broadcasts awaiting receipt by this session'),
  broadcast('read', 'Read a broadcast addressed to this session'),
  broadcast('received', 'Acknowledge receipt of a broadcast', broadcastMutation),
  broadcast('accept', 'Accept a writer hold after receipt', [
    ...broadcastMutation, { names: ['--receipt-id'], value: 'string', required: true },
  ]),
  broadcast('decline', 'Decline a writer hold after receipt', [
    ...broadcastMutation, { names: ['--receipt-id'], value: 'string', required: true },
    { names: ['--reason'], value: 'string', required: true },
  ]),
  broadcast('status', 'Inspect broadcast progress and coverage'),
  broadcast('check', 'Ask HQ to verify a writer hold row', [...broadcastMutation, { names: ['--recipient'], value: 'path' }]),
  broadcast('close', 'Withdraw a notice or request release of a writer hold', broadcastMutation),
  { path: ['quiet-host'], summary: 'Manage quiet-host holds', output: 'none' },
  { path: ['quiet-host', 'open'], summary: 'Open a local quiet-host hold', output: 'json',
    args: [{ name: 'id', value: 'string', required: true }],
    options: [{ names: ['--deadline'], value: 'int', required: true }, { names: ['--expires-at'], value: 'int', required: true }, { names: ['--exemption'], value: 'path' }] },
  { path: ['quiet-host', 'extend'], summary: 'Extend a quiet-host hold', output: 'json',
    args: [{ name: 'id', value: 'string', required: true }],
    options: [{ names: ['--operation-id'], value: 'string' }, { names: ['--revision'], value: 'int', required: true }, { names: ['--expires-at'], value: 'int', required: true }] },
  { path: ['quiet-host', 'close'], summary: 'Release a quiet-host hold', output: 'json',
    args: [{ name: 'id', value: 'string', required: true }],
    options: [{ names: ['--operation-id'], value: 'string' }] },
  { path: ['quiet-host', 'lookup'], summary: 'Return current quiet-host obligations for a registry identity', output: 'json',
    args: [{ name: 'agent-id', value: 'string', required: true }] },
  { path: ['quiet-host', 'status'], summary: 'Inspect a quiet-host hold', output: 'json',
    args: [{ name: 'id', value: 'string', required: true }],
    options: [{ names: ['--verified'], value: 'none' }] },
  { path: ['quiet-host', 'watch'], summary: 'Watch quiet-host status', output: 'json',
    args: [{ name: 'id', value: 'string', required: true }] },
  { path: ['quiet-host', 'received'], summary: 'Acknowledge receipt of a quiet-host hold', output: 'json',
    args: [{ name: 'id', value: 'string', required: true }] },
  { path: ['quiet-host', 'check'], summary: 'Check the caller’s quiet-host evidence', output: 'json',
    args: [{ name: 'id', value: 'string', required: true }] },
  { path: ['quiet-host', 'wait'], summary: 'Wait for authoritative quiet-host release', output: 'json',
    args: [{ name: 'id', value: 'string', required: true }],
    options: [{ names: ['--slice-ms'], value: 'int' }, { names: ['--attachment-id'], value: 'string' }] },
  { path: ['quiet-host', 'enter'], summary: 'Ask to start work that every active quiet-host hold counts as load', output: 'json',
    args: [{ name: 'id', value: 'string', required: true }],
    options: [{ names: ['--pid'], value: 'int', required: true }, { names: ['--label'], value: 'string', required: true }, { names: ['--wait-ms'], value: 'int' }] },
  { path: ['quiet-host', 'leave'], summary: 'End an admitted quiet-host launch', output: 'json',
    args: [{ name: 'id', value: 'string', required: true }] },
  { path: ['addressed'], summary: 'Exchange questions and notices with a bound agent session', output: 'none' },
  { path: ['addressed', 'submit'], summary: 'Send a question or notice to an exact agent session', output: 'json',
    options: [{ names: ['--file'], value: 'path', required: true }] },
  { path: ['addressed', 'answer'], summary: 'Save an attributed answer from the recipient session', output: 'json',
    options: [{ names: ['--file'], value: 'path', required: true }] },
  .../** @type {const} */ ([['get','Read a question or notice as its recipient'], ['status','Inspect delivery, receipt and collection as the sender'],
    ['withdraw','Withdraw a pending question or notice'], ['take','Collect the saved answer']]).map(([verb, summary]) =>
    (/** @type {import('./types.js').Command} */ ({ path: ['addressed', verb], summary, output: 'json',
      args: [{ name: 'id', value: 'string', required: true }] }))),
  { path: ['addressed', 'receive'], summary: 'Acknowledge a notice, or a question and its revision', output: 'json',
    args: [{ name: 'id', value: 'string', required: true }], options: [{ names: ['--revision'], value: 'string' }] },
  ...['list', 'watch'].map((verb) => (/** @type {import('./types.js').Command} */ ({ path: ['addressed', verb],
    summary: verb === 'list' ? 'List the recipient questions and notices' : 'Watch the recipient question and notice stream', output: 'json',
    ...(verb === 'watch' ? { protocol: 'relay socket: newline-delimited addressed entry stream' } : {}),
    options: [{ names: ['--since'], value: 'int' }] }))),
  { path: ['addressed', 'recover'], summary: 'Recover an addressed question or notice from a local terminal', output: 'json',
    args: [{ name: 'verb', value: 'enum', values: ['status', 'withdraw', 'take'], required: true },
      { name: 'id', value: 'string', required: true }] },
  { path: ['addressed', 'context'], summary: "Present queued addressed notices before a busy session's next tool call",
    protocol: 'relay guard: stdout is the reply' },
  { path: ['addressed', 'stop'], summary: 'Present queued addressed questions and notices at an eligible Claude Code Stop',
    protocol: 'relay guard: stdout is the reply', options: [{ names: ['--include-broadcasts'], value: 'none' },
      { names: ['--include-notices'], value: 'none' }] },
  { path: ['peer'], summary: 'Work with one other agent session on a task', output: 'none' },
  { path: ['peer', 'open'], summary: 'Open a run on a task as its lead', args: [{ name: 'task', value: 'string', required: true }] },
  { path: ['peer', 'join'], summary: "Join a task's run as its reviewer", args: [{ name: 'task', value: 'string', required: true }] },
  { path: ['peer', 'send'], summary: 'Send the peer a message from this session', args: [{ name: 'task', value: 'string', required: true }],
    options: [{ names: ['--file'], value: 'path', required: true }, { names: ['--id'], value: 'string' }] },
  { path: ['peer', 'wait'], summary: "Block until the peer's next message; exit 3 closed, 4 peer gone, 5 timeout", args: [{ name: 'task', value: 'string', required: true }],
    options: [{ names: ['--timeout-ms'], value: 'int' }] },
  { path: ['peer', 'show'], summary: "A task's run and who holds each role", args: [{ name: 'task', value: 'string', required: true }] },
  { path: ['peer', 'close'], summary: "End a task's run for both sides", args: [{ name: 'task', value: 'string', required: true }],
    options: [{ names: ['--reason'], value: 'string' }] },
  { path: ['presence'], summary: 'Show or set whether questions go to the inbox', args: [{ name: 'mode', value: 'enum', values: ['here', 'away'], required: false }] },
  { path: ['model'], summary: "The model and effort of a Codex or agy tool call, read from the harness's own record",
    options: [{ names: ['--harness'], value: 'enum', values: ['codex', 'agy'], required: true }] },
];

/** The command whose path is the longest prefix of argv; rest is what follows it. */
/** @param {string[]} argv */
export function commandFor(argv) {
  const matches = COMMANDS.filter((c) => c.path.every((w, i) => argv[i] === w)).sort((a, b) => b.path.length - a.path.length);
  return matches.length ? { cmd: matches[0], rest: argv.slice(matches[0].path.length) } : null;
}
/** @param {...string} words */
export function commandAt(...words) {
  return COMMANDS.find((c) => c.path.length === words.length && c.path.every((w, i) => w === words[i])) ?? null;
}

/** @typedef {'json'|'pretty'} OutputMode */

/** Strip --json/--pretty from anywhere; returns { argv, mode } with mode null when unset. */
/** @param {string[]} argv @param {(message: string) => Error} usage */
export function stripGlobals(argv, usage) {
  /** @type {OutputMode|null} */
  let mode = null;
  const rest = [];
  for (const a of argv) {
    if (a === '--json' || a === '--pretty') { const m = a === '--json' ? 'json' : 'pretty'; if (mode && mode !== m) throw usage('--json and --pretty are mutually exclusive'); mode = m; }
    else rest.push(a);
  }
  return { argv: rest, mode };
}

/** The diagnostics format (errors, and results where the command has any) and, separately,
 *  whether a successful run prints anything: `output = "none"` silences success only. */
/** @param {string|null} flagMode @param {NodeJS.ProcessEnv} env @param {import("./types.js").Command|null} cmd @param {(message: string) => Error} usage
 *  @returns {{mode: OutputMode, silent: boolean}} */
export function resolveMode(flagMode, env, cmd, usage) {
  const mode = flagMode ?? env.RELAY_FORMAT ?? (cmd?.output === 'json' ? 'json' : 'pretty');
  if (mode !== 'json' && mode !== 'pretty') throw usage(`RELAY_FORMAT must be json or pretty, got ${JSON.stringify(mode)}`);
  return { mode, silent: cmd?.output === 'none' };
}

/** @param {import("./types.js").Command} cmd */
export function helpText(cmd) {
  const opts = (cmd.options ?? []).map((o) => `${o.required ? '' : '['}${o.names[0]}${o.value === 'none' ? '' : ` ${o.values ? o.values.join('|') : o.value.toUpperCase()}`}${o.required ? '' : ']'}`);
  const args = (cmd.args ?? []).map((a) => a.name.toUpperCase());
  return `Usage: relay ${[...cmd.path, ...opts, ...args].join(' ')}\n\n${cmd.summary}.\n`;
}

export function rootHelp() {
  return `Usage: relay [--json|--pretty] <command>\n\n${COMMANDS.map((c) => `  ${c.path.join(' ').padEnd(15)} ${c.summary}`).join('\n')}\n\nRun 'relay <command> --help' for details.\n`;
}
