// @ts-check
// pi's extension API (pi 1.1.0). integrations/pi forwards these events; the suffixed settles are
// its own names for pi's one agent_settled. See docs/adapters.md ("Event mappings").
import { createAdapter } from './create-adapter.js';
import { encodeStandardReply } from './reply.js';

/** @type {import("../types.js").Adapter["events"]} */
const events = Object.freeze({
  'session_start': Object.freeze({ kind: 'session-start', level: 'idle' }),
  'agent_start': Object.freeze({ kind: 'activity', level: 'working' }),
  'agent_settled': Object.freeze({ kind: 'turn-end', level: 'done' }),
  'agent_settled:aborted': Object.freeze({ kind: 'idle', level: 'idle' }),
  'agent_settled:error': Object.freeze({ kind: 'turn-error', level: 'error' }),
  'session_shutdown': Object.freeze({ kind: 'session-end', level: null }),
});
/** @type {import("../types.js").Adapter["hookEvents"]} */
const hookEvents = Object.freeze(Object.fromEntries(Object.entries(events).map(([name, { kind }]) => [name, Object.freeze({ kind, registry: true })])));
/** @type {import("../types.js").Adapter["reduceState"]} */
const reduceState = (level) => level;
// pi names its own process: `pi` from its command line in every mode, `pi-rpc` from its RPC entry point.
/** @type {import("../types.js").Adapter["isHarness"]} */
const isHarness = (row) => row.comm === 'pi' || row.comm === 'pi-rpc';
// The extension observes only; its hook process lives at most five seconds.
/** @type {Readonly<Record<string, import("../types.js").Capability>>} */
const replies = Object.freeze({});
/** @type {import("../types.js").Adapter["outerTimeouts"]} */
const outerTimeouts = Object.freeze({ default: 5000, max: Object.freeze({}) });
/** @param {string} nativeEvent @param {import("../types.js").Reply} reply */
const encodeReply = (nativeEvent, reply) => encodeStandardReply(nativeEvent, reply);

export const adapter = createAdapter('pi', {
  events, hookEvents, replies, outerTimeouts, encodeReply, isHarness
});
