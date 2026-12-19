// @ts-check
// Exact process and registry evidence for a detached agent address.
import { isDeepStrictEqual } from 'node:util';
import { isIdentityHarness } from '../harnesses.js';
import { validateHandle } from '../handle.js';
import { relayError } from '../protocol.js';

export const ADDRESS_BATCH = 4;
export const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n);
/** @param {unknown} value @returns {value is string} */
export function isAddressedAgentId(value) {
  if (typeof value !== 'string') return false;
  const colon = value.indexOf(':');
  return colon > 0 && isIdentityHarness(value.slice(0, colon)) && /^[^\p{Cc}]{1,256}$/u.test(value.slice(colon + 1));
}

/** @param {unknown} value @returns {import('../types.js').PeerMember} */
export function validateMember(value) {
  const member = /** @type {Partial<import('../types.js').PeerMember>|null} */ (value);
  if (!member || !isAddressedAgentId(member.agentId)
      || Object.keys(member).some((key) => key !== 'agentId' && key !== 'process')) {
    throw relayError('INVALID_INPUT', 'an addressed binding needs an agent ID and full process handle');
  }
  return { agentId: member.agentId, process: validateHandle(member.process) };
}

/** @param {import('../types.js').PeerMember} member @param {Record<string, import('../types.js').Agent>|null} rows
 * @param {Pick<import('../types.js').ProcessOps,'probe'>} ops @param {import('../types.js').Deadline} [timing]
 * @returns {'alive'|'gone'|'replaced'|'missing'|'unknown'|'ambiguous'|'worker'} */
export function bindingStatus(member, rows, ops, timing) {
  if (!rows) return 'unknown';
  const row = rows[member.agentId];
  if (row?.scope === 'worker') return 'worker';
  const original = ops.probe(member.process, timing).status;
  if (original === 'unknown') return 'unknown';
  if (original === 'dead') {
    if (!row) return 'gone';
    if (!row.process) return 'unknown';
    if (isDeepStrictEqual(row.process, member.process)) return 'gone';
    const current = ops.probe(row.process, timing).status;
    return current === 'dead' ? 'gone' : current === 'alive' ? 'replaced' : 'unknown';
  }

  const shared = Object.values(rows).filter((candidate) => candidate.scope !== 'worker'
    && isDeepStrictEqual(candidate.process, member.process));
  if (shared.length > 1) return 'ambiguous';
  if (row && isDeepStrictEqual(row.process, member.process)) return 'alive';
  if (shared.length === 1 && shared[0].harness === member.agentId.split(':', 1)[0]) return 'replaced';
  return row ? 'unknown' : 'missing';
}

/** @param {import('../types.js').PeerMember} member @param {Record<string, import('../types.js').Agent>|null} rows
 * @param {Pick<import('../types.js').ProcessOps,'probe'>} ops @param {import('../types.js').Deadline} [timing] */
export function requireBinding(member, rows, ops, timing) {
  const status = bindingStatus(member, rows, ops, timing);
  if (status !== 'alive') throw relayError('BINDING_UNCONFIRMED', `cannot confirm addressed session binding (${status})`);
}
