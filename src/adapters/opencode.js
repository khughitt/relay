// @ts-check
import { createAdapter } from './create-adapter.js';
import { encodeStandardReply } from './reply.js';

/** @type {import("../types.js").Adapter["events"]} */
const events = Object.freeze({
  'init': Object.freeze({ kind: 'session-start', level: 'idle' }),
  'session.busy': Object.freeze({ kind: 'activity', level: 'working' }),
  'permission.pending': Object.freeze({ kind: 'needs-approval', level: 'needs-approval' }),
  'session.error': Object.freeze({ kind: 'turn-error', level: 'error' }),
  'session.idle': Object.freeze({ kind: 'idle', level: 'idle' }),
  'dispose': Object.freeze({ kind: 'session-end', level: null }),
});
// OpenCode keeps its existing observation mapping: every event publishes.
/** @type {import("../types.js").Adapter["hookEvents"]} */
const hookEvents = Object.freeze(Object.fromEntries(Object.entries(events).map(([name, { kind }]) => [name, Object.freeze({ kind, registry: true })])));
const ACTIVE = new Set(['working', 'needs-input', 'needs-approval']);
/** @param {import("../types.js").State|null} level @param {import("../types.js").State|null} [previous] */
function reduceState(level, previous) {
  if (level !== 'idle') return level;
  if (previous === 'error') return 'error';
  return (/** @type {Set<unknown>} */ (ACTIVE)).has(previous) ? 'done' : 'idle';
}
/** @type {import("../types.js").Adapter["isHarness"]} */
const isHarness = (row) => row.comm === 'opencode';
// The server plugin observes only; its spawnHook lifetime is five seconds.
/** @type {Readonly<Record<string, import("../types.js").Capability>>} */
const replies = Object.freeze({});
/** @type {import("../types.js").Adapter["outerTimeouts"]} */
const outerTimeouts = Object.freeze({ default: 5000, max: Object.freeze({}) });
/** @param {string} nativeEvent @param {import("../types.js").Reply} reply */
const encodeReply = (nativeEvent, reply) => encodeStandardReply(nativeEvent, reply);

export const adapter = createAdapter('opencode', {
  events, hookEvents, replies, outerTimeouts, encodeReply, isHarness, reduceState
});
