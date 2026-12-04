// @ts-check
import { bindingStatus, monotonicMs } from '../../identity/addressed.js';

/** @typedef {(members: import('../../types.js').PeerMember[], deadline?: number) => Promise<ReturnType<typeof bindingStatus>[]>} ProbeBindings */
/** @param {(timing?:import('../../types.js').Deadline)=>Promise<Record<string,import('../../types.js').Agent>|null>} readAgents
 * @param {Pick<import('../../types.js').ProcessOps, 'probe'>} processOps @returns {ProbeBindings} */
export function checkBindings(readAgents, processOps) {
  return async (members, deadline) => {
    const timing = deadline === undefined ? undefined : { clock: monotonicMs, deadline };
    let rows;
    try { rows = await readAgents(timing); } catch { rows = null; }
    return members.map(member => bindingStatus(member, rows, processOps, timing));
  };
}
