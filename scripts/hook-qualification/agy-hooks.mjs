// @ts-check
// agy's hooks file: write probe files in agy's own shape (one named group, bare command entries), and
// read hq's file back into the relay and bridge lines the qualification compares.
import { isAbsolute } from 'node:path';
import { AGY_BINDINGS, commandWords, parseRelayHookCommand } from './hook-settings.mjs';

const GROUP = 'relay-probe';
const BRIDGE_INTERPRETER = '/usr/bin/python3';

/**
 * The file text for one probe: the relay entries planHooks writes for AGY_BINDINGS, moved into agy's
 * shape, then the native entries. With capture, each relay command runs behind the capture program as
 * `<program> <logDir> <event> -- <planHooks command>`; the words after `--` are planHooks's command. A native-only
 * file (relay false) holds the natives alone.
 * @param {{planHooks: Function, node: string, relayBin: string, subscribersPath: string, outerMs?: number, relay?: boolean,
 *   timeoutSeconds?: number|null, natives?: Record<string, {command: string, timeout?: number}[]>,
 *   capture?: {program: string, logDir: string}|null}} options
 */
export function agyHooksFile({ planHooks, node, relayBin, subscribersPath, outerMs = 60000, relay = true, timeoutSeconds = null, natives = {}, capture = null }) {
  if (!relay && capture) throw new Error('a native-only hooks file has no relay reply to capture');
  const bindings = relay ? AGY_BINDINGS.map((binding) => ({ ...binding, outerMs })) : [];
  const planned = relay ? JSON.parse(planHooks({ text: '{}', harness: 'agy', relayBin, nodeBin: node, subscribersPath, bindings })) : { hooks: {} };
  /** @type {Record<string, {type: string, command: string, timeout?: number}[]>} */
  const events = {};
  for (const binding of bindings) {
    const groups = planned.hooks?.[binding.event] ?? [];
    if (groups.length !== 1 || groups[0].hooks?.length !== 1) throw new Error(`${binding.event}: planHooks wrote ${groups.length} groups, expected one entry`);
    const { type, command, timeout } = groups[0].hooks[0];
    events[binding.event] = [{ type, command: capture ? `${quote(capture.program)} ${quote(capture.logDir)} ${binding.event} -- ${command}` : command,
      timeout: timeoutSeconds ?? timeout }];
  }
  for (const [event, entries] of Object.entries(natives)) {
    events[event] ??= [];
    for (const entry of entries) {
      if (Object.hasOwn(entry, 'matcher')) throw new Error(`${event}: native entries are bare commands, a matcher has no place here`);
      events[event].push({ type: 'command', command: entry.command, ...(entry.timeout === undefined ? {} : { timeout: entry.timeout }) });
    }
  }
  return `${JSON.stringify({ [GROUP]: { enabled: true, ...events } }, null, 2)}\n`;
}

/** @param {string} value */
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * The one group an agy hooks file holds, so a comparison over its event tables is never vacuous.
 * @param {string} text @returns {{name: string, table: Record<string, any[]>}}
 */
export function agyGroup(text) {
  const file = JSON.parse(text);
  if (file === null || typeof file !== 'object' || Array.isArray(file)) throw new Error('agy hooks file: expected an object of groups');
  const names = Object.keys(file);
  if (names.length !== 1) throw new Error(`agy hooks file: expected exactly one group, found ${names.length}`);
  const [name] = names, group = file[name];
  if (group === null || typeof group !== 'object' || Array.isArray(group)) throw new Error(`agy hooks file: group ${name} is not an object`);
  if (group.enabled !== true) throw new Error(`agy hooks file: group ${name} is not enabled`);
  const { enabled, ...table } = group;
  return { name, table };
}

/**
 * The command entries of one event, flattened: a bare entry, or each hook of a matcher group.
 * @param {Record<string, any[]>} table @param {string} event @returns {{command: string}[]}
 */
function commandsOf(table, event) {
  const entries = table[event] ?? [];
  if (!Array.isArray(entries)) throw new Error(`agy hooks file: ${event} is not a list`);
  return entries.flatMap((entry) => Array.isArray(entry?.hooks) ? entry.hooks : [entry]).filter((hook) => typeof hook?.command === 'string');
}

/**
 * The relay lines of one event: commands running `relay.js hook`, bare or behind a capture program's
 * `--`. A relay line is matched by its full command.
 * @param {Record<string, any[]>} table @param {string} event
 * @returns {{program: string, harness: string|null, event: string, command: string}[]}
 */
export function relayLines(table, event) {
  return commandsOf(table, event).flatMap(({ command }) => {
    const words = commandWords(command), dash = words.indexOf('--');
    const hook = parseRelayHookCommand(dash < 0 ? words : words.slice(dash + 1));
    return hook ? [{ program: words[dash < 0 ? 0 : dash + 1], harness: hook.harness, event: hook.event, command }] : [];
  });
}

/**
 * The bridge line of one event, or null, in either form hq renders: `agy-hook EVENT [--runtime DIR]
 * [--delegate CMD]… [--guard CMD]`, found through the inherited PATH, or `/usr/bin/python3 agy-hook EVENT … --search-path
 * DIR:DIR…`, where neither the interpreter nor an owner is. A rollback restores the first. It is matched by its program,
 * event and exact delegate and guard lists; the rest is context. Several, and a mix of the two forms, are refused.
 * @param {Record<string, any[]>} table @param {string} event
 * @returns {{program: string, event: string, delegates: string[], guard: string|null, runtime: string|null,
 *   interpreter: string|null, searchPath: string[]|null, command: string}|null}
 */
export function bridgeLine(table, event) {
  const lines = commandsOf(table, event).flatMap(({ command }) => {
    const words = commandWords(command), start = words.slice(0, 2).findIndex((word) => /(^|\/)agy-hook$/.test(word));
    if (start < 0) return [];
    const interpreter = start ? words[0] : null;
    if (interpreter !== null && interpreter !== BRIDGE_INTERPRETER) throw new Error(`${command}: unknown bridge interpreter ${interpreter}`);
    /** @type {string[]} */ const delegates = [];
    let guard = null, runtime = null, searchPath = null;
    for (let at = start + 2; at < words.length; at += 2) {
      const [flag, value] = [words[at], words[at + 1]];
      if (value === undefined) throw new Error(`${command}: ${flag} has no value`);
      if (flag === '--delegate') delegates.push(value);
      else if (flag === '--guard') guard = value;
      else if (flag === '--runtime') runtime = value;
      else if (flag === '--search-path') searchPath = value.split(':');
      else throw new Error(`${command}: unknown bridge flag ${flag}`);
    }
    if ((interpreter === null) !== (searchPath === null)) throw new Error(`${command}: the bridge interpreter and --search-path come together`);
    if (searchPath && !searchPath.every((directory) => isAbsolute(directory))) throw new Error(`${command}: --search-path must list absolute directories`);
    return [{ program: words[start], event: words[start + 1], delegates, guard, runtime, interpreter, searchPath, command }];
  });
  if (lines.length > 1) throw new Error(`agy hooks file: ${lines.length} bridge lines on ${event}`);
  return lines[0] ?? null;
}

/**
 * The deployed relay binding of one event in hq's agy table: its one relay line, in the installed form
 * (`node …/bin/relay.js hook --harness agy --outer-ms N --subscribers FILE EVENT`), and its handler timeout.
 * @param {Record<string, any[]>} table @param {string} event
 * @returns {{entry: string, config: string, outerMs: number, timeout: number|null, command: string}}
 */
export function deployedAgyRelayBinding(table, event) {
  const lines = relayLines(table, event);
  if (lines.length !== 1) throw new Error(`expected one deployed relay ${event} line, found ${lines.length}`);
  const command = parseRelayHookCommand(commandWords(lines[0].command), { strict: true });
  const outerMs = Number(command?.outer);
  if (!command || command.harness !== 'agy' || command.event !== event || !Number.isSafeInteger(outerMs) || outerMs < 500) {
    throw new Error(`unrecognized deployed relay ${event} command`);
  }
  const hook = commandsOf(table, event).find((entry) => entry.command === lines[0].command);
  const timeout = /** @type {{timeout?: unknown}|undefined} */ (hook)?.timeout;
  return { entry: command.entry, config: command.config, outerMs, timeout: typeof timeout === 'number' ? timeout : null, command: lines[0].command };
}
