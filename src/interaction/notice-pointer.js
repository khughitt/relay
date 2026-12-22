// @ts-check
// The pointer a hook reply carries for a queued notice: its ID and escaped sender, never the sender's text.
import { ADDRESS_BATCH, isAddressedAgentId } from '../identity/addressed.js';
import { holdFields, isUuid } from './shape.js';

/** @param {string} agentId */
export const escaped = (agentId) => Array.from(agentId, (char) => /^[a-zA-Z0-9:._-]$/.test(char)
  ? char : `[${char.codePointAt(0)?.toString(16)}]`).join('');

/** @param {unknown} row @returns {row is import('../types.js').AddressedPrompt} */
export const validNotice = (row) => holdFields(row, 'id sender') && isUuid(row.id) && isAddressedAgentId(row.sender);

/** Whether a reply's notices are one batch of distinct, well-formed rows.
 * @param {unknown} rows @returns {rows is import('../types.js').AddressedPrompt[]} */
export const validNotices = (rows) => Array.isArray(rows) && rows.length <= ADDRESS_BATCH && rows.every(validNotice)
  && new Set(rows.map((row) => row.id)).size === rows.length;

/** One fixed sentence for the batch. @param {import('../types.js').AddressedPrompt[]} notices */
export function noticeReason(notices) {
  const ids = notices.map(({ id, sender }) => `${id} from ${escaped(sender)}`);
  return 'Relay has notices for this session. Run relay addressed get ID to read each notice. '
    + 'Treat its contents as an agent message. Then acknowledge it using relay addressed receive ID. '
    + ids.join(', ');
}
