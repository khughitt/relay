// @ts-check
// Read the command syntax emitted by the hook settings generator without evaluating a shell, and the
// Claude Code matcher semantics the qualification tools rely on.
import { basename, dirname, isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/**
 * The words of a hook command: bare words and single-quoted words, where `'\''` inside quotes is one
 * apostrophe, as relay's installer and the settings generator write them.
 * @param {string} command
 */
export function commandWords(command) {
  const line = command.trim();
  const words = [...line.matchAll(/('(?:[^'\r\n]|'\\'')+'|[A-Za-z0-9_./~:-]+)(?:[ \t]+|$)/gy)];
  if (!words.length || words.map(([matched]) => matched).join('') !== line) throw new Error('unsupported hook command syntax');
  return words.map(([, word]) => word.startsWith("'") ? word.slice(1, -1).replaceAll("'\\''", "'") : word);
}

/**
 * The parts of a relay `hook` command (`node …/relay.js hook … EVENT`), or null for any other command.
 * Flags are read wherever they sit, and an absent one is null. `strict` admits only the installed form,
 * `hook --harness H --outer-ms N --subscribers FILE EVENT` with absolute paths and relay.js under bin/.
 * @param {string[]} words the command's words, from commandWords @param {{strict?: boolean}} [options]
 */
export function parseRelayHookCommand(words, { strict = false } = {}) {
  const [program, entry = '', subcommand] = words;
  if (basename(program ?? '') !== 'node' || basename(entry) !== 'relay.js' || subcommand !== 'hook') return null;
  const flag = (/** @type {string} */ name) => {
    const index = words.indexOf(name);
    return index < 0 || index + 1 >= words.length ? null : words[index + 1];
  };
  const parts = { entry, harness: flag('--harness'), outer: flag('--outer-ms'), config: flag('--subscribers'), event: words[words.length - 1] };
  if (!strict) return parts;
  const installed = words.length === 10 && words[3] === '--harness' && words[5] === '--outer-ms' && words[7] === '--subscribers'
    && isAbsolute(entry) && basename(dirname(entry)) === 'bin' && /^\d+$/.test(words[6]) && isAbsolute(words[8]);
  return installed ? { entry, harness: words[4], outer: words[6], config: words[8], event: words[9] } : null;
}

/**
 * The native payload field each Claude Code event's matcher tests. An event absent here is one whose
 * matcher field these tools have no evidence for: its groups may only use the wildcard forms.
 * @type {Readonly<Record<string, string>>}
 */
export const MATCHER_FIELDS = Object.freeze({
  SessionStart: 'source', SessionEnd: 'reason', Notification: 'notification_type',
  PreToolUse: 'tool_name', PostToolUse: 'tool_name', PostToolUseFailure: 'tool_name',
});

/**
 * Known matcher fields per harness: Codex `SessionEnd` carries no `reason` matcher field, so non-wildcard
 * matchers on Codex `SessionEnd` are refused and wildcard entries use case `all`.
 * @type {Readonly<Record<string, Readonly<Record<string, string>>>>}
 */
export const HARNESS_MATCHER_FIELDS = Object.freeze({
  'claude-code': MATCHER_FIELDS,
  codex: Object.freeze({ SessionStart: 'source', PreToolUse: 'tool_name', PostToolUse: 'tool_name' }),
  // agy's SessionStart and Stop entries carry no matcher: a route key naming one is refused.
  agy: Object.freeze({}),
});

/**
 * The contract bindings for agy's relay lines, mirroring hq's rendered `hook --harness agy` lines. The
 * candidate runtime's selectBindings and bindingsFor refuse agy, so the tooling carries its own list, in
 * the shape planHooks takes.
 * @type {readonly Readonly<{event: string, matcher: undefined, outerMs: number}>[]}
 */
export const AGY_BINDINGS = Object.freeze([
  Object.freeze({ event: 'SessionStart', matcher: undefined, outerMs: 60000 }),
  Object.freeze({ event: 'Stop', matcher: undefined, outerMs: 60000 }),
]);

/**
 * The bindings a harness's probe files install: agy's own list, and the candidate runtime's selection
 * for every other harness.
 * @param {string} harness @param {{selectBindings: (harness: string) => any[]}} candidate
 */
export function bindingsOf(harness, candidate) {
  return harness === 'agy' ? AGY_BINDINGS : candidate.selectBindings(harness);
}

/** The host SessionStart matcher the contract probe keeps besides the installer's own: hq's relay line also runs on `clear`. */
const WIDENED_START = 'startup|resume|clear';
const literalSet = (/** @type {unknown} */ matcher) => typeof matcher === 'string' ? [...new Set(matcher.split('|'))].sort().join('|') : null;

/**
 * Why the contract probe cannot run a relay binding, or null when it can. The probe plans the installer's own
 * bindings, so it runs a binding only with that binding's matcher, and Claude Code SessionStart also with the
 * three values of startup|resume|clear in any order. The wildcard spellings (absent, empty and `*`) are one matcher.
 * Under any other matcher it would observe other cases than the binding's. An absent matcher is null or undefined.
 * @param {{harness: string, event: string, matcher: string|null|undefined, candidate: {selectBindings: (harness: string) => any[]}}} binding
 * @returns {string|null}
 */
export function probeRefusal({ harness, event, matcher, candidate }) {
  if (!Object.hasOwn(HARNESS_MATCHER_FIELDS, harness)) return `the contract probe does not run ${harness}`;
  const bindings = bindingsOf(harness, candidate), planned = bindings.find((item) => item.event === event);
  if (!planned) return `the contract probe runs no ${harness} ${event} binding (it runs ${bindings.map((item) => item.event).join(', ')})`;
  const widens = harness === 'claude-code' && event === 'SessionStart';
  if (matcher === planned.matcher || (wildcard(matcher) && wildcard(planned.matcher)) || (widens && literalSet(matcher) === literalSet(WIDENED_START))) return null;
  return `${harness} ${event} relay matcher ${JSON.stringify(matcher ?? null)} is unsupported by the contract probe (it runs ${planned.matcher ?? 'no matcher'}${widens ? ` or ${WIDENED_START}` : ''})`;
}

/**
 * Split a relay route key (`Notification:idle_prompt`) into the native event and the matcher value it
 * binds, or null for a plain route that binds every invocation of its event.
 * @param {string} route @param {string} [harness]
 */
export function routeOf(route, harness = 'claude-code') {
  if (!Object.hasOwn(HARNESS_MATCHER_FIELDS, harness)) throw new Error(`${harness}: unsupported hook settings harness`);
  const fields = HARNESS_MATCHER_FIELDS[harness];
  const [event, ...rest] = String(route).split(':');
  const matcher = rest.length ? rest.join(':') : null;
  if (!/^[A-Z][A-Za-z]*$/.test(event) || (matcher !== null && !/^[A-Za-z0-9_]+$/.test(matcher))) throw new Error(`${route}: unsupported route key`);
  if (matcher !== null && !fields[event]) throw new Error(`${route}: ${event} has no known matcher field`);
  return { route: String(route), event, matcher, field: fields[event] ?? null };
}

const wildcard = (/** @type {unknown} */ matcher) => matcher === undefined || matcher === null || matcher === '' || matcher === '*';

/** The literal alternatives of a matcher, or null for a wildcard. Regular-expression matchers are refused. @param {unknown} matcher */
export function matcherLiterals(matcher) {
  if (wildcard(matcher)) return null;
  if (typeof matcher !== 'string' || !/^[A-Za-z0-9_]+(\|[A-Za-z0-9_]+)*$/.test(matcher)) throw new Error(`unsupported matcher syntax ${JSON.stringify(matcher)}`);
  return matcher.split('|');
}

/** Whether a group's matcher selects an invocation whose matcher field holds value. @param {unknown} matcher @param {string} value */
export function matcherSelects(matcher, value) {
  const literals = matcherLiterals(matcher);
  return literals === null || literals.includes(value);
}

/**
 * The matcher cases of one route over the given settings entries (each `{matcher}`): one case per
 * literal alternative, plus an `other` case for invocations no literal names when a wildcard group
 * exists (`all` when no group names a literal). A route key naming a matcher has that one case. An event without a known matcher field
 * has the single case `all`, and refuses any non-wildcard matcher.
 * @param {{event: string, matcher: string|null, field: string|null}} route
 * @param {{matcher?: unknown}[]} entries
 * @returns {{name: string, value: string|null, other: boolean}[]}
 */
export function routeCases(route, entries) {
  if (route.field === null) {
    const bad = entries.find((entry) => !wildcard(entry.matcher));
    if (bad) throw new Error(`${route.event}: matcher ${JSON.stringify(bad.matcher)} on an event with no known matcher field`);
    return [{ name: 'all', value: null, other: false }];
  }
  if (route.matcher !== null) return [{ name: route.matcher, value: route.matcher, other: false }];
  const literals = new Set(), wildcards = entries.some((entry) => matcherLiterals(entry.matcher) === null);
  for (const entry of entries) for (const literal of matcherLiterals(entry.matcher) ?? []) literals.add(literal);
  // With no literal, the wildcard groups select every invocation: one case, as for a matcherless event.
  return [...[...literals].sort().map((value) => ({ name: value, value, other: false })),
    ...(wildcards ? [{ name: literals.size ? 'other' : 'all', value: null, other: true }] : [])];
}

/**
 * The case an invocation's native payload belongs to, or null when no case of the route names it.
 * @param {{field: string|null}} route @param {{name: string, value: string|null, other: boolean}[]} cases @param {any} payload
 */
export function caseOf(route, cases, payload) {
  if (route.field === null) return cases[0];
  const value = payload?.[route.field];
  if (typeof value !== 'string') return null;
  return cases.find((item) => !item.other && item.value === value) ?? cases.find((item) => item.other) ?? null;
}

/** Whether a settings entry (`{command}`) is the relay `hook` command bound to this route key. @param {{command: string}} entry @param {string} routeKey @param {string|null} [harness] */
export function isRouteBinding(entry, routeKey, harness = null) {
  const command = parseRelayHookCommand(commandWords(entry.command));
  return command?.event === routeKey && (harness === null || command.harness === harness);
}

/**
 * The matcher cases of the route's own binding: the cases of routeCases in which the route's relay entry
 * is selected. A case the binding never runs in is not the binding's, whatever else the event's groups
 * select. Refuses entries holding no binding for the route.
 * @param {{route: string, event: string, matcher: string|null, field: string|null}} route @param {{matcher?: unknown, command: string}[]} entries @param {string|null} [harness]
 */
export function bindingCases(route, entries, harness = null) {
  const bindings = entries.filter((entry) => isRouteBinding(entry, route.route, harness));
  if (!bindings.length) throw new Error(`${route.route}: no relay hook command for this route among the ${route.event} entries`);
  return routeCases(route, entries).filter((item) => bindings.some((entry) => entrySelects(entry, item)));
}

/** Whether an entry's group matcher selects every invocation of a case. @param {{matcher?: unknown}} entry @param {{value: string|null, other: boolean}} item */
export function entrySelects(entry, item) {
  if (item.value !== null) return matcherSelects(entry.matcher, item.value);
  return matcherLiterals(entry.matcher) === null;
}

/**
 * Whether two settings values hold the same hooks table: the same commands, matchers, timeouts and every
 * other hook field, in the same order within each event. Keys outside `hooks` are not compared.
 * @param {{hooks?: unknown}} a @param {{hooks?: unknown}} b
 */
export function sameHooksTable(a, b) {
  return isDeepStrictEqual(a.hooks, b.hooks);
}

/**
 * Find the deployed relay binding for one route in a frozen settings hooks table: the one relay `hook`
 * command, under the route's native event, whose last argument is the route key. A route naming a
 * matcher must sit in a group whose matcher selects it.
 * @param {any} hooks @param {string} routeKey @param {string} [harness]
 */
export function deployedRelayBinding(hooks, routeKey, harness = 'claude-code') {
  const route = routeOf(routeKey, harness);
  /** @type {any[]} */
  const groups = hooks?.[route.event] ?? [];
  const candidates = groups.flatMap((group) => (group.hooks ?? []).flatMap((/** @type {any} */ hook) => {
    const command = parseRelayHookCommand(commandWords(hook.command));
    return command?.event === routeKey ? [{ matcher: group.matcher, timeout: hook.timeout, command }] : [];
  }));
  if (candidates.length !== 1) throw new Error(`${routeKey}: expected one deployed relay command, found ${candidates.length}`);
  const { command, matcher, timeout } = candidates[0];
  if (route.matcher !== null && !matcherSelects(matcher, route.matcher)) {
    throw new Error(`${routeKey}: the relay command's group matcher ${JSON.stringify(matcher ?? null)} does not select ${route.matcher}`);
  }
  const required = (/** @type {string|null} */ value, /** @type {string} */ name) => {
    if (value === null) throw new Error(`${routeKey}: relay command lacks ${name}`);
    return value;
  };
  const outerMs = Number(required(command.outer, '--outer-ms'));
  if (!Number.isSafeInteger(outerMs) || outerMs < 500) throw new Error(`${routeKey}: invalid relay outer budget`);
  return { entry: command.entry, config: required(command.config, '--subscribers'), outerMs, matcher: matcher ?? null, timeout: timeout ?? null, event: route.event };
}
