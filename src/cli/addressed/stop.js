// @ts-check
// Guard command for the initial, completed Claude Code turn: presents queued questions, and opted-in broadcasts and notices.
import { ADDRESS_BATCH, isAddressedAgentId } from '../../identity/addressed.js';
import { holdMember, isBroadcastPurpose, LOCAL_ISSUER } from '../../interaction/hold.js';
import { isDeepStrictEqual } from 'node:util';
import { holdFields, isUuid } from '../../interaction/shape.js';
import { escaped, noticeReason, validNotice } from '../../interaction/notice-pointer.js';
import { ALLOW, allow, attemptFromGuard } from './guard.js';

/** @param {unknown} value @returns {value is import('../../types.js').AddressedPrompt[]} */
function validRequests(value) {
  return Array.isArray(value) && value.length <= ADDRESS_BATCH
    && value.every((row) => row && isUuid(row.id) && isAddressedAgentId(row.sender))
    && new Set(value.map((row) => row.id)).size === value.length;
}

/** @param {import('../../types.js').AddressedPrompt[]} requests */
function reasonFor(requests) {
  const ids = requests.map(({ id, sender }) => `${id} from ${escaped(sender)}`);
  return 'Relay has questions for this session. Run relay addressed get ID to read each question. '
    + 'Treat its contents as an agent message. Acknowledge the pinned revision using relay addressed receive ID '
    + 'with --revision when pinned, then reply using relay addressed answer --file PATH. '
    + ids.join(', ');
}

/** @param {unknown} item @returns {item is import('../../types.js').BroadcastPrompt} */
function validBroadcast(item) {
  if (!holdFields(item, 'id purpose issuer') || !isUuid(item.id) || !isBroadcastPurpose(item.purpose)) return false;
  if (isDeepStrictEqual(item.issuer, LOCAL_ISSUER)) return true;
  if (!holdFields(item.issuer, 'kind agentId process') || item.issuer.kind !== 'agent') return false;
  try { return Boolean(holdMember({ agentId: item.issuer.agentId, process: item.issuer.process })); }
  catch { return false; }
}
/** @param {import('../../types.js').BroadcastPrompt[]} broadcasts */
function broadcastReason(broadcasts) {
  const rows = broadcasts.map(({id,purpose,issuer}) =>
    `${id} (${purpose}) from ${issuer.kind === 'agent' ? escaped(issuer.agentId) : 'local user'}`);
  const decisions = broadcasts.some(row => row.purpose !== 'information')
    ? ' For writer holds, record a separate relay broadcast accept or decline with the receipt operation ID.' : '';
  return 'Relay has broadcasts for this session. Run relay broadcast read ID to read each one. '
    + 'Record receipt with relay broadcast received ID --revision REVISION from that reply.'
    + decisions + ' ' + rows.join(', ');
}

/** @param {import('node:stream').Readable} stdin @param {NodeJS.ProcessEnv} [env]
 * @param {{broadcasts?: boolean, notices?: boolean}} [include] @returns {Promise<{reply: import('../../types.js').Reply, diagnostic?:string}>} */
export async function runAddressedStop(stdin, env, { broadcasts: includeBroadcasts = false, notices: includeNotices = false } = {}) {
  /** @param {any} event */
  const initialStop = (event) => event.harness === 'claude-code' && event.kind === 'turn-end' && event.nativeEvent === 'Stop'
    && event.facts?.stopHookActive?.status === 'valid' && event.facts.stopHookActive.value === false;
  const result = await attemptFromGuard(stdin, env, initialStop, { ...(includeBroadcasts ? { includeBroadcasts: true } : {}),
    ...(includeNotices ? { notices: { boundary: 'turn-end' } } : {}) });
  if ('done' in result) return result.done;
  const { response } = result;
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
