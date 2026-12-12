// @ts-check
// Shared by the addressed presenters (relay addressed stop and relay addressed context): read the guard envelope,
// bind the invoking session, and make one bounded agent.attempt call. A presenter never refuses on its own failure:
// it allows, naming a fixed ADDRESSED_LOOKUP_FAILED token.
import { readNativeInput } from '../../adapters/payload.js';
import { paths } from '../../bus/paths.js';
import { createProcessOps } from '../../bus/proc.js';
import { readSnapshot } from '../../bus/transaction.js';
import { isAddressedAgentId, monotonicMs, requireBinding, validateMember } from '../../identity/addressed.js';
import { holdFields } from '../../interaction/hold.js';
import { isUuid } from '../../interaction/message.js';
import { servePaths } from '../../serve/socket-path.js';
import { connectSocket } from '../../serve/client.js';

export const ALLOW = /** @type {const} */ ({ decision: 'allow' });
/** @typedef {'UNAVAILABLE'|'DEADLINE'|'INVALID_REPLY'|'UNCONFIRMED'} LookupFailure */
/** @typedef {{reply: import('../../types.js').Reply, diagnostic?: LookupFailure}} PresenterResult */
/** @param {LookupFailure} diagnostic @returns {PresenterResult} */
export const allow = (diagnostic) => ({ reply: ALLOW, diagnostic });

/** @param {string} agentId */
export const escaped = (agentId) => Array.from(agentId, (char) => /^[a-zA-Z0-9:._-]$/.test(char)
  ? char : `[${char.codePointAt(0)?.toString(16)}]`).join('');

/** @param {unknown} row @returns {row is import('../../types.js').AddressedPrompt} */
export const validNotice = (row) => holdFields(row, 'id sender') && isUuid(row.id) && isAddressedAgentId(row.sender);

/** One fixed pointer per notice: its ID and escaped sender, never the sender's text.
 * @param {import('../../types.js').AddressedPrompt[]} notices */
export function noticeReason(notices) {
  const ids = notices.map(({ id, sender }) => `${id} from ${escaped(sender)}`);
  return 'Relay has notices for this session. Run relay addressed get ID to read each notice. '
    + 'Treat its contents as an agent message. Then acknowledge it using relay addressed receive ID. '
    + ids.join(', ');
}

/** Read the guard envelope and, when `eligible` accepts its event, make one agent.attempt with `fields` for the
 * invoking session under the envelope's delivery deadline.
 * @param {import('node:stream').Readable} stdin @param {NodeJS.ProcessEnv|undefined} env
 * @param {(event: any) => boolean} eligible @param {Record<string, unknown>} fields
 * @returns {Promise<{done: PresenterResult}|{response: Record<string, any>}>} */
export async function attemptFromGuard(stdin, env, eligible, fields) {
  let frame;
  try { frame = JSON.parse((await readNativeInput(stdin)).toString('utf8')); }
  catch { return { done: allow('UNCONFIRMED') }; }
  const event = frame?.event;
  if (frame?.schema !== 2 || frame.type !== 'event' || event?.identity?.status !== 'valid' || !eligible(event)) return { done: { reply: ALLOW } };
  const identity = event.identity.value;
  if (identity?.agentId !== `${event.harness}:${identity?.sessionId}`) return { done: allow('UNCONFIRMED') };
  const deadline = frame.deliveryDeadline;
  const remaining = deadline - monotonicMs();
  if (!Number.isSafeInteger(deadline) || remaining <= 0 || remaining > 60_000) return { done: allow('DEADLINE') };
  let actor;
  try { actor = validateMember({ agentId: identity.agentId, process: frame.sessionHandle }); }
  catch { return { done: allow('UNCONFIRMED') }; }

  const signal = AbortSignal.timeout(remaining);
  let response;
  try {
    const registry = paths(env);
    const conn = await connectSocket(servePaths(registry.stateDir).socketPath, { signal, maxReplyBytes: 8192 });
    try {
      const timing = { clock: monotonicMs, deadline };
      const snapshot = await readSnapshot({ paths: registry, ...timing });
      requireBinding(actor, snapshot?.agents ?? null, createProcessOps(), timing);
      if (signal.aborted || monotonicMs() >= deadline) return { done: allow('DEADLINE') };
      response = await conn.request('agent.attempt', { actor, deadline, ...fields });
    } finally {
      conn.close();
      await conn.closed;
    }
  } catch (error) {
    if (signal.aborted || monotonicMs() >= deadline) return { done: allow('DEADLINE') };
    const code = (/** @type {import('../../types.js').Failure} */ (error)).code;
    return { done: allow(code === 'SERVE_UNAVAILABLE' ? 'UNAVAILABLE' : code === 'INVALID_REPLY' ? 'INVALID_REPLY' : 'UNCONFIRMED') };
  }
  if (signal.aborted || monotonicMs() >= deadline) return { done: allow('DEADLINE') };
  if (response?.ok !== true) return { done: allow(response?.ok === false ? 'UNCONFIRMED' : 'INVALID_REPLY') };
  return { response };
}
