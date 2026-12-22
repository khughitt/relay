// @ts-check
// What the quiet-host and broadcast services share: the inbox and host they are given, the actors and rows they match,
// and the membership captured from the registry, including rows without usable handles.
import { isDeepStrictEqual } from 'node:util';
import { isAddressedAgentId } from '../identity/addressed.js';
import { HOLD_LIMITS, LOCAL_ISSUER, holdMember } from '../interaction/hold.js';

/** @typedef {import('../types.js').HoldRow} Row */
/** @typedef {import('../types.js').Snapshot} Snapshot */
/** @typedef {Pick<import('../types.js').ProcessOps,'probe'>} ProcessOps */
/** @typedef {{host:string, verify:import('./hold-verifier.js').Verify, readRegistry:(timing:import('../types.js').Deadline)=>Promise<import('../types.js').Snapshot|null>}} HoldHost */
/** @typedef {{store:Pick<Awaited<ReturnType<typeof import('../interaction/store.js').loadStore>>['store'],'get'|'activeHolds'|'blockingHolds'|'openLaunches'>,
 * serial:<T>(fn:(now:number)=>T|Promise<T>)=>Promise<T>,
 * current:(id:string,now:number,visible:(entry:import('../types.js').Entry|null)=>boolean)=>Promise<import('../types.js').Entry|null>,
 * commit:(result:import('../types.js').Result)=>Promise<{entry:import('../types.js').Entry,error:import('../types.js').Refusal|null}>,
 * subscribe:(fn:(event:import('../types.js').InboxEvent)=>void)=>()=>void,
 * processOps:Pick<import('../types.js').ProcessOps,'probe'>, clock:()=>number}} InboxBoundary */
/** @param {unknown} actor @returns {import('../types.js').AddressedActor} */
export const actorOf = (actor) => isDeepStrictEqual(actor, LOCAL_ISSUER) ? LOCAL_ISSUER : holdMember(actor);
/** @param {import('../types.js').Agent} agent */
function member(agent) {
  try { return holdMember({ agentId: agent.id, process: agent.process }); }
  catch { return null; }
}
/** @param {import('../types.js').Handle|null} handle @param {ProcessOps} processOps @param {import('../types.js').Deadline} timing @returns {Row['live']} */
export function liveness(handle, processOps, timing) {
  if (!handle) return 'unknown';
  try {
    const { status } = processOps.probe(handle, timing);
    if (status === 'dead') return 'gone';
    if (status === 'alive') return 'alive';
  } catch { /* missing evidence */ }
  return 'unknown';
}
/** @param {import('../types.js').Agent} agent @param {import('../types.js').Agent[]} agents */
function unambiguous(agent, agents) {
  return agent.scope === 'worker' || agents.filter((other) => other.scope !== 'worker'
    && isDeepStrictEqual(other.process, agent.process)).length === 1;
}
/** @param {import('../types.js').PeerMember} binding @param {Snapshot|null} snapshot
 * @param {ProcessOps} processOps @param {import('../types.js').Deadline} timing */
export function boundMember(binding, snapshot, processOps, timing) {
  const agent = snapshot?.agents[binding.agentId];
  return Boolean(agent && isDeepStrictEqual(agent.process, binding.process)
    && unambiguous(agent, Object.values(snapshot?.agents ?? {}))
    && liveness(binding.process, processOps, timing) === 'alive');
}
/** @param {Snapshot|null} snapshot @param {ProcessOps} processOps @param {import('../types.js').Deadline} timing
 * @param {'issuance'|'entrant'} source @param {import('../types.js').PeerMember|null} [exempt] */
export function inventory(snapshot, processOps, timing, source, exempt = null) {
  const candidates = Object.values(snapshot?.agents ?? {});
  /** @type {Row[]} */
  const rows = [];
  let overflow = false;
  for (const agent of candidates) {
    if (!isAddressedAgentId(agent.id)) { overflow = true; continue; }
    const bound = member(agent);
    if (exempt && isDeepStrictEqual(bound, exempt)) continue;
    if (rows.length === HOLD_LIMITS.rows) { overflow = true; break; }
    const process = bound?.process ?? null;
    const root = agent.scope === 'worker' && agent.root ? snapshot?.agents[agent.root] : undefined;
    rows.push({ agentId: agent.id, process, root: root ? member(root) : null, source,
      live: unambiguous(agent, candidates) ? liveness(process, processOps, timing) : 'unknown',
      receivedAt: null, waits: [], waited: false, woke: false, observation: null, unavailable: false });
  }
  return { rows, overflow, inventoryUnavailable: snapshot === null };
}
/** @param {Pick<Row,'agentId'|'process'>} row @param {import('../types.js').PeerMember} actor */
export const matches = (row, actor) => row.agentId === actor.agentId && isDeepStrictEqual(row.process, actor.process);
