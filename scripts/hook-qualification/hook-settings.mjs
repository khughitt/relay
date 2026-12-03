// @ts-check
// Read the command syntax emitted by the hook settings generator without evaluating a shell, and the
// Claude Code matcher semantics the qualification tools rely on.
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/** @param {string} command */
export function commandWords(command) {
  const line = command.trim();
  const words = [...line.matchAll(/('[^'\r\n]+'|[A-Za-z0-9_./~:-]+)(?:[ \t]+|$)/gy)];
  if (!words.length || words.map(([matched]) => matched).join('') !== line) throw new Error('unsupported hook command syntax');
  return words.map(([, word]) => word.startsWith("'") ? word.slice(1, -1) : word);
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
 * Split a relay route key (`Notification:idle_prompt`) into the native event and the matcher value it
 * binds, or null for a plain route that binds every invocation of its event.
 * @param {string} route
 */
export function routeOf(route) {
  const [event, ...rest] = String(route).split(':');
  const matcher = rest.length ? rest.join(':') : null;
  if (!/^[A-Z][A-Za-z]*$/.test(event) || (matcher !== null && !/^[A-Za-z0-9_]+$/.test(matcher))) throw new Error(`${route}: unsupported route key`);
  if (matcher !== null && !MATCHER_FIELDS[event]) throw new Error(`${route}: ${event} has no known matcher field`);
  return { route: String(route), event, matcher, field: MATCHER_FIELDS[event] ?? null };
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

/** Whether a settings entry (`{command}`) is the relay `hook` command bound to this route key. @param {{command: string}} entry @param {string} routeKey */
export function isRouteBinding(entry, routeKey) {
  const words = commandWords(entry.command);
  return basename(words[0]) === 'node' && basename(words[1] ?? '') === 'relay.js' && words[2] === 'hook' && words.at(-1) === routeKey;
}

/**
 * The matcher cases of the route's own binding: the cases of routeCases in which the route's relay entry
 * is selected. A case the binding never runs in is not the binding's, whatever else the event's groups
 * select. Refuses entries holding no binding for the route.
 * @param {{route: string, event: string, matcher: string|null, field: string|null}} route @param {{matcher?: unknown, command: string}[]} entries
 */
export function bindingCases(route, entries) {
  const bindings = entries.filter((entry) => isRouteBinding(entry, route.route));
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
 * @param {any} hooks @param {string} routeKey
 */
export function deployedRelayBinding(hooks, routeKey) {
  const route = routeOf(routeKey);
  /** @type {any[]} */
  const groups = hooks?.[route.event] ?? [];
  const candidates = groups.flatMap((group) => (group.hooks ?? []).map((/** @type {any} */ hook) => ({ matcher: group.matcher, timeout: hook.timeout, words: commandWords(hook.command) })))
    .filter((/** @type {{words: string[]}} */ { words }) => basename(words[0]) === 'node' && basename(words[1] ?? '') === 'relay.js'
      && words[2] === 'hook' && words.at(-1) === routeKey);
  if (candidates.length !== 1) throw new Error(`${routeKey}: expected one deployed relay command, found ${candidates.length}`);
  const { words, matcher, timeout } = candidates[0];
  if (route.matcher !== null && !matcherSelects(matcher, route.matcher)) {
    throw new Error(`${routeKey}: the relay command's group matcher ${JSON.stringify(matcher ?? null)} does not select ${route.matcher}`);
  }
  const flag = (/** @type {string} */ name) => {
    const index = words.indexOf(name);
    if (index < 0 || index + 1 >= words.length) throw new Error(`${routeKey}: relay command lacks ${name}`);
    return words[index + 1];
  };
  const outerMs = Number(flag('--outer-ms'));
  if (!Number.isSafeInteger(outerMs) || outerMs < 500) throw new Error(`${routeKey}: invalid relay outer budget`);
  return { entry: words[1], config: flag('--subscribers'), outerMs, matcher: matcher ?? null, timeout: timeout ?? null, event: route.event };
}
