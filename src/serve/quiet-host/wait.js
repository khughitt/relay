// @ts-check
// Attachments survive a transport disconnect and are removed by detach or proven process death.
import { isDeepStrictEqual } from 'node:util';
import { HOLD_LIMITS, updateHold } from '../../interaction/hold.js';
import { validateHandle } from '../../handle.js';
import { relayError } from '../../protocol.js';
import { liveness, matches } from '../hold-membership.js';

/** @typedef {import('../../types.js').HoldEntry} Hold */
/** @typedef {import('../../types.js').PeerMember} Member */
/** @typedef {{actor:Member,id:string,attachmentId:string,process:import('../../types.js').Handle}} Attachment */
/** @typedef {{id:string,attachmentId:string,expiresAt:number,outcome:'held'|'released',close:Hold['close']}} WaitReply */
/** @param {Hold} entry @param {string} attachmentId @returns {WaitReply} */
function reply(entry, attachmentId) {
  return { id: entry.id, attachmentId, expiresAt: entry.expiresAt,
    outcome: entry.close ? 'released' : 'held', close: entry.close };
}

/** @param {Pick<import('../hold-membership.js').InboxBoundary,'serial'|'subscribe'|'processOps'> & {
 * get:(id:string,now:number)=>Promise<Hold>, save:(entry:Hold)=>Promise<Hold>, authorize:(actor:Member)=>Promise<void>
 * }} boundary */
export function holdWait({ serial, subscribe, processOps, get, save, authorize }) {
  /** @param {Attachment} input @param {number} now @param {Hold} entry @param {{detach:boolean,releasedRevision?:number}} change */
  async function update(input, now, entry, { detach, releasedRevision }) {
    const row = entry.rows.find((r) => matches(r, input.actor));
    if (!row || row.live === 'gone') throw relayError('FORBIDDEN', 'no live quiet-host row for this wait binding');
    const handle = validateHandle(input.process);
    const existing = row.waits.find((wait) => wait.id === input.attachmentId);
    if (existing && !isDeepStrictEqual(existing.process, handle)) throw relayError('ID_CONFLICT', 'attachment ID belongs to a different process');
    if (detach) {
      if (!existing) return entry;
      const woke = releasedRevision === undefined ? row.woke : entry.close !== null && releasedRevision === entry.close.revision;
      if (releasedRevision !== undefined && !woke) throw relayError('STALE_HOLD', 'wait acknowledgement needs the recorded close revision');
      return save(updateHold(entry, now, 'detach', { rows: entry.rows.map((r) => r === row
        ? { ...r, woke, waits: row.waits.filter((wait) => wait !== existing) } : r) }));
    }
    if (existing) return entry;
    if (row.waits.length === HOLD_LIMITS.waits) {
      if (entry.close) return entry; // delivering the saved close needs no additional durable capacity
      throw relayError('CAPACITY', 'quiet-host row has no free wait slot');
    }
    return save(updateHold(entry, now, 'attach', { rows: entry.rows.map((r) => r === row
      ? { ...r, waited: row.waited || !entry.close, waits: [...row.waits, { id: input.attachmentId, process: handle }] } : r) }));
  }
  return {
    /** @param {Attachment} input @param {(reply:WaitReply)=>void} push */
    async attach(input, push) {
      await authorize(input.actor);
      const handle = validateHandle(input.process);
      if (Buffer.byteLength(JSON.stringify(handle)) > 680
        || liveness(handle, processOps, { deadline: performance.now() + 1000 }) !== 'alive') {
        throw relayError('BINDING_UNCONFIRMED', 'wait process is not alive or its handle is too large');
      }
      return serial(async (now) => {
        const entry = await update(input, now, await get(input.id, now), { detach: false });
        const unsubscribe = entry.close ? () => {} : subscribe((event) => {
          if (event.type !== 'entry' || event.entry.id !== input.id || event.entry.kind !== 'hold' || event.entry.purpose !== 'quiet-host' || !event.entry.close) return;
          unsubscribe();
          push(reply(event.entry, input.attachmentId));
        });
        return { reply: reply(entry, input.attachmentId), unsubscribe };
      });
    },
    /** @param {Attachment} input @param {number} [releasedRevision] */
    async detach(input, releasedRevision) {
      await authorize(input.actor);
      return serial(async (now) => {
        const entry = await update(input, now, await get(input.id, now), { detach: true, releasedRevision });
        return { id: entry.id, attachmentId: input.attachmentId };
      });
    },
  };
}
