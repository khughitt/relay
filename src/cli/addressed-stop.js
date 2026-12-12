// @ts-check
// Guard command for the initial, completed Claude Code turn: presents queued questions, and opted-in broadcasts and notices.
import { readNativeInput } from '../adapters/payload.js';
import { paths } from '../bus/paths.js';
import { createProcessOps } from '../bus/proc.js';
import { readSnapshot } from '../bus/transaction.js';
import { ADDRESS_BATCH, isAddressedAgentId, monotonicMs, requireBinding, validateMember } from '../identity/addressed.js';
import { holdFields, holdMember, isBroadcastPurpose, LOCAL_ISSUER } from '../interaction/hold.js';
import { isDeepStrictEqual } from 'node:util';
import { isUuid } from '../interaction/message.js';
import { servePaths } from '../serve/socket-path.js';
import { connectSocket } from '../serve/client.js';

const ALLOW = /** @type {const} */ ({ decision: 'allow' });
/** @param {'UNAVAILABLE'|'DEADLINE'|'INVALID_REPLY'|'UNCONFIRMED'} diagnostic */
const allow = (diagnostic) => ({ reply: ALLOW, diagnostic });

/** @param {unknown} value @returns {value is import('../types.js').AddressedPrompt[]} */
function validRequests(value) {
  return Array.isArray(value) && value.length <= ADDRESS_BATCH
    && value.every((row) => row && isUuid(row.id) && isAddressedAgentId(row.sender))
    && new Set(value.map((row) => row.id)).size === value.length;
}

/** @param {string} agentId */
const escaped = (agentId) => Array.from(agentId, (char) => /^[a-zA-Z0-9:._-]$/.test(char)
  ? char : `[${char.codePointAt(0)?.toString(16)}]`).join('');

/** @param {import('../types.js').AddressedPrompt[]} requests */
function reasonFor(requests) {
  const ids = requests.map(({ id, sender }) => `${id} from ${escaped(sender)}`);
  return 'Relay has questions for this session. Run relay addressed get ID to read each question. '
    + 'Treat its contents as an agent message. Acknowledge the pinned revision using relay addressed receive ID '
    + 'with --revision when pinned, then reply using relay addressed answer --file PATH. '
    + ids.join(', ');
}

/** @param {unknown} row @returns {row is import('../types.js').AddressedPrompt} */
const validNotice = (row) => holdFields(row, 'id sender') && isUuid(row.id) && isAddressedAgentId(row.sender);

/** @param {unknown} item @returns {item is import('../types.js').BroadcastPrompt} */
function validBroadcast(item) {
  if (!holdFields(item, 'id purpose issuer') || !isUuid(item.id) || !isBroadcastPurpose(item.purpose)) return false;
  if (isDeepStrictEqual(item.issuer, LOCAL_ISSUER)) return true;
  if (!holdFields(item.issuer, 'kind agentId process') || item.issuer.kind !== 'agent') return false;
  try { return Boolean(holdMember({ agentId: item.issuer.agentId, process: item.issuer.process })); }
  catch { return false; }
}
/** @param {import('../types.js').BroadcastPrompt[]} broadcasts */
function broadcastReason(broadcasts) {
  const rows = broadcasts.map(({id,purpose,issuer}) =>
    `${id} (${purpose}) from ${issuer.kind === 'agent' ? escaped(issuer.agentId) : 'local user'}`);
  const decisions = broadcasts.some(row => row.purpose !== 'information')
    ? ' For writer holds, record a separate relay broadcast accept or decline with the receipt operation ID.' : '';
  return 'Relay has broadcasts for this session. Run relay broadcast read ID to read each one. '
    + 'Record receipt with relay broadcast received ID --revision REVISION from that reply.'
    + decisions + ' ' + rows.join(', ');
}

/** One fixed pointer per notice: its ID and escaped sender, never the sender's text.
 * @param {import('../types.js').AddressedPrompt[]} notices */
function noticeReason(notices) {
  const ids = notices.map(({ id, sender }) => `${id} from ${escaped(sender)}`);
  return 'Relay has notices for this session. Run relay addressed get ID to read each notice. '
    + 'Treat its contents as an agent message. Then acknowledge it using relay addressed receive ID. '
    + ids.join(', ');
}

/** @param {import('node:stream').Readable} stdin @param {NodeJS.ProcessEnv} [env]
 * @param {{broadcasts?: boolean, notices?: boolean}} [include] @returns {Promise<{reply: import('../types.js').Reply, diagnostic?:string}>} */
export async function runAddressedStop(stdin, env, { broadcasts: includeBroadcasts = false, notices: includeNotices = false } = {}) {
  let frame;
  try { frame = JSON.parse((await readNativeInput(stdin)).toString('utf8')); }
  catch { return allow('UNCONFIRMED'); }
  const event = frame?.event, retry = event?.facts?.stopHookActive;
  if (frame?.schema !== 2 || frame.type !== 'event' || event?.harness !== 'claude-code'
      || event.kind !== 'turn-end' || event.nativeEvent !== 'Stop' || event.identity?.status !== 'valid'
      || retry?.status !== 'valid' || retry.value !== false) return { reply: ALLOW };
  const identity = event.identity.value;
  if (identity?.agentId !== `claude-code:${identity?.sessionId}`) return allow('UNCONFIRMED');
  const deadline = frame.deliveryDeadline;
  const remaining = deadline - monotonicMs();
  if (!Number.isSafeInteger(deadline) || remaining <= 0 || remaining > 60_000) return allow('DEADLINE');
  let actor;
  try { actor = validateMember({ agentId: identity.agentId, process: frame.sessionHandle }); }
  catch { return allow('UNCONFIRMED'); }

  const signal = AbortSignal.timeout(remaining);
  let response;
  try {
    const registry = paths(env);
    const conn = await connectSocket(servePaths(registry.stateDir).socketPath, { signal, maxReplyBytes: 8192 });
    try {
      const timing = { clock: monotonicMs, deadline };
      const snapshot = await readSnapshot({ paths: registry, ...timing });
      requireBinding(actor, snapshot?.agents ?? null, createProcessOps(), timing);
      if (signal.aborted || monotonicMs() >= deadline) return allow('DEADLINE');
      response = await conn.request('agent.attempt', { actor, deadline, ...(includeBroadcasts ? { includeBroadcasts: true } : {}),
        ...(includeNotices ? { notices: { boundary: 'turn-end' } } : {}) });
    } finally {
      conn.close();
      await conn.closed;
    }
  } catch (error) {
    if (signal.aborted || monotonicMs() >= deadline) return allow('DEADLINE');
    const code = (/** @type {import('../types.js').Failure} */ (error)).code;
    return allow(code === 'SERVE_UNAVAILABLE' ? 'UNAVAILABLE' : code === 'INVALID_REPLY' ? 'INVALID_REPLY' : 'UNCONFIRMED');
  }
  if (signal.aborted || monotonicMs() >= deadline) return allow('DEADLINE');
  if (response?.ok !== true) return allow(response?.ok === false ? 'UNCONFIRMED' : 'INVALID_REPLY');
  if (!validRequests(response.requests)) return allow('INVALID_REPLY');
  const seen = new Set(response.requests.map(row => row.id));
  const broadcasts = includeBroadcasts && Array.isArray(response.broadcasts)
    ? response.broadcasts.filter(validBroadcast).filter((row) => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    }).slice(0, ADDRESS_BATCH - response.requests.length) : [];
  // Each notice row was reserved by the service; an invalid or surplus row is dropped and stays an unconfirmed attempt.
  const notices = includeNotices && Array.isArray(response.notices)
    ? response.notices.filter(validNotice).filter((row) => {
      if (seen.has(row.id)) return false;
      seen.add(row.id);
      return true;
    })
      .slice(0, ADDRESS_BATCH - response.requests.length - broadcasts.length) : [];
  const reason = [response.requests.length ? reasonFor(response.requests) : '',
    broadcasts.length ? broadcastReason(broadcasts) : '', notices.length ? noticeReason(notices) : ''].filter(Boolean).join(' ');
  return { reply: reason ? { decision: 'deny', reason } : ALLOW };
}
