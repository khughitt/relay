// @ts-check
// Mid-turn presentation for a busy Claude Code or Codex session, inside the dispatch that holds its next tool call: ask
// the service whether this binding has a notice, and only then reserve each one's push slot on the same connection. It
// runs in dispatch because the tool call waits for it and a second relay process would cost most of the latency bound.
import { monotonicMs } from '../identity/addressed.js';
import { noticeReason, validNotices } from '../interaction/notice-pointer.js';

/** The lookup's share of the budget: the warm serial p95 delta published in docs/adapters.md ("Route qualification"),
 * as a bound on the one round trip every relayed tool call makes. A slower service is a skipped lookup, and the notice
 * keeps its slots for the next tool call or the turn end. */
export const LOOKUP_MS = 100;

/** @typedef {'empty'|'unavailable'|'deadline'} Skipped Nothing was reserved. */
/** @typedef {'UNAVAILABLE'|'DEADLINE'|'INVALID_REPLY'|'UNCONFIRMED'|'NOT_RESERVED'} Failed A reservation was asked for and
 *  not presented. NOT_RESERVED: the service reserved nothing after a positive lookup, because it could not confirm a
 *  binding or another boundary, a receipt, a withdrawal or the clock settled the notice first. */
/** @typedef {{context: string}|{skipped: Skipped}|{failed: Failed}} Presentation context is the pointer to show. */

/** Present this binding's notices before a tool call. The lookup is answered from the service's in-memory index and is
 * a hint: the service confirms the binding, slot, state and expiry when it reserves. The caller passes the service
 * client, so this subsystem does not depend on the service.
 * @param {{connect: typeof import('../serve/client.js').connectSocket, socketPath: string, actor: import('../types.js').PeerMember,
 *  deadline: number}} request deadline is monotonic and covers the lookup and the reservation
 * @returns {Promise<Presentation>} */
export async function presentMidTurn({ connect, socketPath, actor, deadline }) {
  const abort = new AbortController();
  let until = 0;
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  /** Aborting destroys the connection, which rejects the request in flight. @param {number} at */
  const bound = (at) => { until = at; clearTimeout(timer); timer = setTimeout(() => abort.abort(), Math.max(0, at - monotonicMs())); };
  const late = () => abort.signal.aborted || monotonicMs() >= until;
  bound(Math.min(deadline, monotonicMs() + LOOKUP_MS));
  let conn, reserving = false;
  try {
    if (late()) return { skipped: 'deadline' };
    conn = await connect(socketPath, { signal: abort.signal, maxReplyBytes: 8192 });
    const lookup = await conn.request('agent.pending', { actor, boundary: 'mid-turn' });
    if (late()) return { skipped: 'deadline' };
    if (lookup?.ok !== true || typeof lookup.pending !== 'boolean') return { skipped: 'unavailable' };
    if (!lookup.pending) return { skipped: 'empty' };
    reserving = true;
    bound(deadline);
    const reply = await conn.request('agent.attempt', { actor, deadline, notices: { boundary: 'mid-turn' } });
    if (late()) return { failed: 'DEADLINE' };
    if (reply?.ok !== true) return { failed: reply?.ok === false ? 'UNCONFIRMED' : 'INVALID_REPLY' };
    if (!validNotices(reply.notices)) return { failed: 'INVALID_REPLY' };
    return reply.notices.length ? { context: noticeReason(reply.notices) } : { failed: 'NOT_RESERVED' };
  } catch (caught) {
    if (late()) return reserving ? { failed: 'DEADLINE' } : { skipped: 'deadline' };
    if (!reserving) return { skipped: 'unavailable' };
    return { failed: /** @type {import('../types.js').Failure} */ (caught).code === 'INVALID_REPLY' ? 'INVALID_REPLY' : 'UNAVAILABLE' };
  } finally {
    clearTimeout(timer);
    // The answer is in hand: drop the connection rather than wait for the service to close its side.
    abort.abort();
    if (conn) await conn.closed;
  }
}
