// @ts-check
// Quiet-host operations share the inbox commit chain and do policy probes outside it.
import { isDeepStrictEqual } from 'node:util';
import { relayError } from '../../protocol.js';
import { isUuid } from '../../interaction/message.js';
import { HOLD_LIMITS, LOCAL_ISSUER, holdExemption, holdMember, holdTime, makeHold, updateHold, closeHold } from '../../interaction/hold.js';
import { inventory, liveness } from './membership.js';

/** @typedef {import('../../types.js').HoldEntry} Hold */
/** @typedef {import('../../types.js').AddressedActor} Actor */
/** @typedef {import('./verifier.js').Request} Request */
/** @typedef {{host:string, verify:import('./verifier.js').Verify, readRegistry:(timing:import('../../types.js').Deadline)=>Promise<import('../../types.js').Snapshot|null>}} QuietHostOptions */
/** @typedef {{store:Pick<Awaited<ReturnType<typeof import('../../interaction/store.js').loadStore>>['store'],'get'|'all'>,
 * serial:<T>(fn:(now:number)=>T|Promise<T>)=>Promise<T>,
 * current:(id:string,now:number,visible:(entry:import('../../types.js').Entry|null)=>boolean)=>Promise<import('../../types.js').Entry|null>,
 * commit:(result:import('../../types.js').Result)=>Promise<{entry:import('../../types.js').Entry,error:import('../../types.js').Refusal|null}>,
 * processOps:Pick<import('../../types.js').ProcessOps,'probe'>, clock:()=>number}} InboxBoundary */

const fail = (/** @type {string} */ code, /** @type {string} */ message) => { throw relayError(code, message); };
/** @param {unknown} actor @returns {Actor} */
function actorOf(actor) { return isDeepStrictEqual(actor, LOCAL_ISSUER) ? LOCAL_ISSUER : holdMember(actor); }
/** @param {unknown} id @returns {string} */
function requestId(id) {
  if (typeof id !== 'string' || !isUuid(id)) throw relayError('INVALID_INPUT', 'quiet-host IDs must be UUIDs');
  return id;
}
/** @param {Hold} hold */
const opened = (hold) => ({ id: hold.id, revision: 1, expiresAt: hold.initialExpiry, snapshot: hold.snapshot });
/** @param {Hold} hold */
const closed = (hold) => ({ id: hold.id, close: hold.close });

/** @param {InboxBoundary} inbox @param {QuietHostOptions} options */
export function createQuietHost({ store, serial, current, commit, processOps, clock }, { host, verify, readRegistry }) {
  const read = async () => {
    try { return await readRegistry({ deadline: performance.now() + 1000 }); }
    catch { return null; }
  };
  /** @param {string} id @param {number} now */
  async function get(id, now) {
    const entry = await current(id, now, (e) => e?.kind === 'hold');
    if (entry?.kind !== 'hold') throw relayError('NOT_FOUND', 'no such quiet-host request');
    return entry;
  }
  /** @param {Hold} entry */
  async function save(entry) { return /** @type {Hold} */ ((await commit({ entry, changed: true, error: null })).entry); }
  /** @param {Request['call']} call @param {string} id @param {number} revision @param {Record<string,unknown>} [fields] */
  const frame = (call, id, revision, fields = {}) => /** @type {Request} */ ({ schema: 1, call, id, revision, host, purpose: 'quiet-host', ...fields });
  /** @param {Request} proposal */
  async function authorize(proposal) {
    const reply = await verify(proposal);
    if (!reply) fail('VERIFIER_UNAVAILABLE', 'quiet-host authorization is unavailable');
    if (reply?.authorized !== true) fail('FORBIDDEN', 'quiet-host authorization was denied');
  }
  /** @param {Actor} actor */
  const localOnly = (actor) => { if (!('kind' in actor)) fail('FORBIDDEN', 'only the local user may open or extend a quiet-host hold'); };
  /** @param {unknown} value @returns {number} */
  function expiry(value) {
    if (typeof value !== 'number' || !holdTime(value)) throw relayError('INVALID_INPUT', 'quiet-host time must be epoch milliseconds');
    return value;
  }
  /** @param {Hold} saved @param {{deadline:number,expiresAt:number,exemption:Hold['exemption']}} p */
  function replayOpen(saved, p) {
    if (saved.deadline !== p.deadline || saved.initialExpiry !== p.expiresAt || !isDeepStrictEqual(saved.exemption, p.exemption)) {
      fail('ID_CONFLICT', 'request ID already names a different quiet-host proposal');
    }
    return opened(saved);
  }
  /** @param {Hold} hold @param {string} operationId @param {number} revision @param {number} expiresAt */
  function replayExtension(hold, operationId, revision, expiresAt) {
    const done = hold.extensions.find((e) => e.id === operationId);
    if (!done) return null;
    if (done.revision !== revision + 1 || done.expiresAt !== expiresAt) fail('ID_CONFLICT', 'extension operation ID already used');
    return { id: hold.id, revision: done.revision, expiresAt: done.expiresAt };
  }
  return {
    /** @param {{actor:unknown,id:unknown,deadline:unknown,expiresAt:unknown,exemption:unknown}} input */
    async open(input) {
      const actor = actorOf(input.actor);
      localOnly(actor);
      const id = requestId(input.id), deadline = expiry(input.deadline), expiresAt = expiry(input.expiresAt);
      const exemption = holdExemption(input.exemption);
      const p = { deadline, expiresAt, exemption };
      const seen = await serial(() => store.get(id));
      if (seen?.kind === 'hold') return replayOpen(seen, p);
      if (seen) fail('ID_CONFLICT', 'request ID already used by the inbox');
      if (deadline < clock() || expiresAt < deadline || expiresAt <= clock()) fail('INVALID_INPUT', 'quiet-host deadline and expiry must be in order and in the future');
      await authorize(frame('authorize', id, 0, { operationId: id, issuer: actor, ...p, releaser: exemption?.releaser ? exemption.member : null }));
      const [snapshot, reply] = await Promise.all([read(), verify(frame('coverage', id, 1))]);
      const timing = { deadline: performance.now() + 1000 };
      if (exemption && (!isDeepStrictEqual(snapshot?.agents[exemption.member.agentId]?.process, exemption.member.process)
        || liveness(exemption.member.process, processOps, timing) !== 'alive')) fail('BINDING_UNCONFIRMED', 'cannot verify the exempt session');
      const members = inventory(snapshot, processOps, timing, 'issuance', exemption?.member);
      return serial(async (now) => {
        const prior = store.get(id);
        if (prior?.kind === 'hold') return replayOpen(prior, p);
        if (prior) fail('ID_CONFLICT', 'request ID already used by the inbox');
        if (now >= expiresAt) fail('STALE_HOLD', 'authorization completed after expiry');
        const entry = makeHold({ id, host, openedAt: now, ...p, deadline: Math.max(now, deadline),
          snapshot: snapshot ? `${snapshot.generation}:${snapshot.revision}` : null, rows: members.rows });
        return opened(await save({ ...entry, deadline, deadlineMissed: now > deadline, coverage: reply?.coverage ?? null,
          overflow: members.overflow, inventoryUnavailable: members.inventoryUnavailable }));
      });
    },
    /** @param {{actor:unknown,id:unknown,operationId:unknown,revision:unknown,expiresAt:unknown}} input */
    async extend(input) {
      const actor = actorOf(input.actor);
      localOnly(actor);
      const id = requestId(input.id), operationId = requestId(input.operationId), revision = expiry(input.revision), expiresAt = expiry(input.expiresAt);
      const previous = await serial((now) => get(id, now));
      const replay = replayExtension(previous, operationId, revision, expiresAt);
      if (replay) return replay;
      if (previous.state !== 'active' || previous.revision !== revision) fail('STALE_HOLD', 'quiet-host lifecycle revision changed');
      if (expiresAt <= previous.expiresAt) fail('INVALID_INPUT', 'new expiry must be strictly later');
      if (previous.extensions.length === HOLD_LIMITS.extensions) fail('CAPACITY', 'quiet-host extension history is full');
      const { issuer, exemption, deadline } = previous;
      await authorize(frame('authorize', id, revision, { operationId, issuer, exemption, deadline, expiresAt, releaser: exemption?.releaser ? exemption.member : null }));
      return serial(async (now) => {
        const current = await get(id, now);
        const again = replayExtension(current, operationId, revision, expiresAt);
        if (again) return again;
        if (current.revision !== revision || current.state !== 'active') fail('STALE_HOLD', 'quiet-host lifecycle revision changed');
        const record = { id: operationId, revision: revision + 1, expiresAt };
        const updated = await save(updateHold(current, now, 'extend', {
          revision: record.revision, expiresAt, extensions: [...current.extensions, record],
        }));
        return { id, revision: updated.revision, expiresAt: updated.expiresAt };
      });
    },
    /** @param {{actor:unknown,id:unknown,operationId:unknown}} input */
    async close(input) {
      const actor = actorOf(input.actor);
      const id = requestId(input.id), operationId = requestId(input.operationId);
      const snapshot = 'kind' in actor ? null : await read();
      const live = 'kind' in actor || (isDeepStrictEqual(snapshot?.agents[actor.agentId]?.process, actor.process)
        && liveness(actor.process, processOps, { deadline: performance.now() + 1000 }) === 'alive');
      return serial(async (now) => {
        const entry = await get(id, now);
        if (!('kind' in actor) && !(live && entry.exemption?.releaser && isDeepStrictEqual(actor, entry.exemption.member))) {
          fail('FORBIDDEN', 'only the local user or designated exempt binding may close this hold');
        }
        if (entry.close) return closed(entry);
        return closed(await save(closeHold(entry, { at: now, actor, reason: 'explicit', operationId }, now)));
      });
    },
  };
}
