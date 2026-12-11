// @ts-check
// Schema-2 hook events for subscribers. A HookEvent is the policy view of one native hook; the
// registry Event (schema 1, src/protocol.js) stays the publication view. Fields are explicit Facts
// with bounds, so policy can see a missing or invalid value instead of a coerced one.
// See docs/adapters.md ("Hook events").
import { adapterFor, hookEventOf } from './index.js';
import { absolutePath, object, reject } from './hook-fields.js';
import { parseNativeObject } from './payload.js';
import { relayError, validateEvent } from '../protocol.js';

export const HOOK_KINDS = Object.freeze(['session-start', 'prompt', 'before-tool', 'after-tool', 'tool-error', 'activity', 'idle',
  'needs-input', 'needs-approval', 'turn-end', 'turn-error', 'session-end', 'child-start', 'child-stop', 'model-change',
  'compact-start', 'compact-end']);
export const TOOL_KINDS = Object.freeze(['before-tool', 'after-tool', 'tool-error']);

// Events normalized here whose cwd came from the invoking directory rather than the native
// payload. Registry publication needs the native cwd, so registryEventFor refuses them.
/** @type {WeakMap<object, {nativeCwd: boolean, toolInput?: Record<string, any>}>} */
const provenance = new WeakMap();

/**
 * Normalizes one native hook payload into a schema-2 HookEvent.
 * @param {string} harness @param {string} nativeEvent @param {unknown} raw @param {{invokingCwd: string}} options
 * @returns {import("../types.js").HookEvent}
 */
export function normalizeHookEvent(harness, nativeEvent, raw, { invokingCwd } = /** @type {{invokingCwd: string}} */ ({})) {
  if (!absolutePath(invokingCwd)) throw relayError('USAGE', 'normalizeHookEvent requires an absolute invokingCwd');
  const adapter = adapterFor(harness);
  const { kind } = hookEventOf(adapter, nativeEvent);
  const data = parseNativeObject(raw);
  const { identity, nativeCwd, tool, facts, private: fields, rawInput } = adapter.projectHook(nativeEvent, data);
  const event = { schema: /** @type {2} */ (2), kind, harness: adapter.harness, nativeEvent,
    cwd: nativeCwd ?? invokingCwd, identity, facts, tool, private: fields };
  // A tool input that is an object but crosses a structural bound is an invalid private fact, not a
  // malformed event: only a guard that would receive it fails closed (dispatch). The registry keeps
  // publishing the native object, as the released normalizeEvent did.
  const oversize = kind === 'before-tool' && event.private.toolInput?.status === 'invalid' && object(rawInput);
  if (kind === 'before-tool' && (event.tool?.name.status !== 'valid' || (event.private.toolInput?.status !== 'valid' && !oversize))) reject('invalid native tool fields');
  provenance.set(event, { nativeCwd: nativeCwd !== null, ...(oversize ? { toolInput: rawInput } : {}) });
  return event;
}

/**
 * The registry Event a hook event publishes, or null for metadata events with no registry effect.
 * Accepts only an event returned by normalizeHookEvent, whose cwd provenance is known.
 * @param {import("../types.js").HookEvent} event @returns {import("../types.js").Event|null}
 */
export function registryEventFor(event) {
  const origin = provenance.get(event);
  if (origin === undefined) throw relayError('USAGE', 'registryEventFor requires an event returned by normalizeHookEvent');
  const adapter = adapterFor(event.harness);
  if (!hookEventOf(adapter, event.nativeEvent).registry) return null;
  if (event.identity.status !== 'valid') reject('registry publication requires a usable identity');
  if (!origin.nativeCwd) reject('registry publication requires the native cwd');
  const { agentId, sessionId, root } = event.identity.value;
  const stopFact = adapter.stopFlagOf(event.facts);
  if (stopFact?.status === 'invalid') reject('invalid stop flag');
  const stopHookActive = stopFact?.status === 'valid' ? stopFact.value : undefined;
  const background = adapter.backgroundForHook?.(event.private.backgroundTasks);
  let tool = null;
  if (event.kind === 'before-tool') {
    const name = /** @type {string} */ (/** @type {{status: 'valid', value: string}} */ (event.tool?.name).value);
    const fact = event.private.toolInput;
    const input = fact?.status === 'valid' ? fact.value : origin.toolInput;
    tool = { name, input, command: name === 'Bash' && typeof input.command === 'string' ? input.command : null };
  }
  return validateEvent({ schema: 1, kind: adapter.events[event.nativeEvent].kind, harness: event.harness, nativeEvent: event.nativeEvent,
    agentId, sessionId, ...(root === undefined ? {} : { root }), cwd: event.cwd,
    ...(stopHookActive === undefined ? {} : { stopHookActive }), ...(background === undefined ? {} : { background }), tool });
}

/**
 * The stdin envelope for one subscriber. Notices and guards omitting privateFields receive every
 * applicable private field; guards with privateFields (including []) and observers receive only
 * the keys they selected for this native event.
 * @param {import("../types.js").HookEvent} event @param {import("../types.js").Subscriber} subscriber @param {import("../types.js").RegistryAccess} registry
 * @returns {import("../types.js").SubscriberEnvelope}
 */
export function projectEnvelope(event, subscriber, registry) {
  let selected = event.private;
  if (subscriber.role === 'observer' || (subscriber.role === 'guard' && subscriber.privateFields !== undefined)) {
    const fields = subscriber.privateFields?.find((entry) => entry.nativeEvent === event.nativeEvent)?.fields ?? [];
    selected = Object.fromEntries(fields.filter((key) => Object.hasOwn(event.private, key)).map((key) => [key, event.private[key]]));
  }
  return { schema: 2, type: 'event', subscriber: subscriber.name, event: { ...event, private: selected }, registry };
}
