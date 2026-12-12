// @ts-check
// Optional addressed presenters in dispatch: which notice route an event offers, and the in-process negative fast
// path that keeps frequent mid-turn hooks from spawning a presenter when nothing is pending (records
// relay/docs/specs/addressed-session-notices.md, "Delivery and evidence"). The Stop presenter is never gated here.
import { monotonicMs } from '../identity/addressed.js';
import { NOTICE_ROUTES } from './routes.js';

/** @typedef {'pending'|'empty'|'unavailable'|'deadline'} LookupOutcome */

/** The longest a mid-turn lookup may hold a tool call: the warm serial p95 bound over the baseline that a relayed
 * route must meet (docs/adapters.md, "Route qualification"). A service slower than this is treated as unavailable for this event; the
 * notice keeps its slots for the next tool call or the turn end. */
export const LOOKUP_MS = 100;

/** The notice route row an event offers a presenter, or null when the event is not eligible: a valid identity on a
 * routed harness and native event, and at Stop only the initial, non-retry turn end.
 * @param {import('../types.js').HookEvent} event */
export function presenterRoute(event) {
  if (event.identity.status !== 'valid') return null;
  const route = NOTICE_ROUTES.find((row) => row.harness === event.harness && row.nativeEvent === event.nativeEvent) ?? null;
  if (route?.boundary === 'turn-end') {
    const retry = event.facts.stopHookActive;
    if (event.kind !== 'turn-end' || retry?.status !== 'valid' || retry.value !== false) return null;
  }
  return route;
}

/** Ask the service whether an exact binding has a notice eligible at a boundary. The answer is a hint the attempt
 * revalidates at commit; it never reads the registry or writes. Bounded by the monotonic deadline. The caller passes the
 * service client, so this subsystem never loads the service modules on the hook path.
 * @param {{connect: typeof import('../serve/client.js').connectSocket, socketPath: string, actor: import('../types.js').PeerMember,
 *  boundary: 'mid-turn'|'turn-end', deadline: number}} request
 * @returns {Promise<LookupOutcome>} */
export async function lookupPending({ connect, socketPath, actor, boundary, deadline }) {
  const remaining = Math.floor(deadline - monotonicMs());
  if (remaining <= 0) return 'deadline';
  const signal = AbortSignal.timeout(remaining);
  let conn;
  try {
    conn = await connect(socketPath, { signal, maxReplyBytes: 1024 });
    const reply = await Promise.race([conn.request('agent.pending', { actor, boundary }),
      new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
    if (monotonicMs() >= deadline) return 'deadline';
    if (reply?.ok !== true || typeof reply.pending !== 'boolean') return 'unavailable';
    return reply.pending ? 'pending' : 'empty';
  } catch {
    return signal.aborted || monotonicMs() >= deadline ? 'deadline' : 'unavailable';
  } finally {
    if (conn) { conn.close(); await conn.closed; }
  }
}

/** Whether to launch an optional presenter: the Stop presenter always may; a mid-turn presenter only after a
 * positive lookup, otherwise the skip is recorded.
 * @param {{route: {boundary: 'mid-turn'|'turn-end'}, nativeEvent: string, lookup: () => Promise<LookupOutcome>, diagnostics: string[]}} gate */
export async function admitPresenter({ route, nativeEvent, lookup, diagnostics }) {
  if (route.boundary !== 'mid-turn') return true;
  const outcome = await lookup();
  if (outcome === 'pending') return true;
  diagnostics.push(`ADDRESSED_DELIVERY_SKIPPED: ${nativeEvent} ${outcome}`);
  return false;
}
