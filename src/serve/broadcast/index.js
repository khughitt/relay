// @ts-check
// Broadcast admission, recipient visibility and the private socket operations.
import { isDeepStrictEqual } from 'node:util';
import { relayError } from '../../protocol.js';
import { monotonicMs } from '../../identity/addressed.js';
import { holdFields, isUuid } from '../../interaction/shape.js';
import { applyHoldClock, broadcastDigest, broadcastRowIndex, closeBroadcast, holdExemption, holdMember,
  HOLD_LIMITS, LOCAL_ISSUER, holdTerminal, holdText, holdTime, isBroadcastPurpose, receiveBroadcast, requireBroadcastAcquisition,
  STRONG_HOLD_LIMITS, updateBroadcast, validStrongCoverage } from '../../interaction/hold.js';
import { applyObservation, fresh, replayCheck } from './evidence.js';
import { boundMember, inventory } from '../quiet-host/membership.js';

/** @typedef {import('../../types.js').BroadcastEntry} Broadcast */
/** @typedef {import('../../types.js').StrongHoldEntry} StrongHold */
/** @typedef {import('../quiet-host/verifier.js').Request} Frame */
/** @typedef {import('../../types.js').BroadcastRow} Row */
/** @typedef {import('../../types.js').PeerMember} Member */
/** @typedef {import('../../types.js').AddressedActor} Actor */
/** @typedef {import('../../types.js').BroadcastPrompt} Prompt */
/** @typedef {import('../quiet-host/index.js').QuietHostOptions} HostOptions */
/** @typedef {Omit<import('../quiet-host/index.js').InboxBoundary,'store'|'subscribe'> & {
 * store: Awaited<ReturnType<typeof import('../../interaction/store.js').loadStore>>['store']
 * }} InboxBoundary */
/** @param {import('../../types.js').Entry|null} entry @returns {entry is Broadcast} */
const isBroadcast = (entry) => entry?.kind === 'hold' && entry.purpose !== 'quiet-host';
/** @param {unknown} value */
function idOf(value) {
  if (typeof value !== 'string' || !isUuid(value)) throw relayError('INVALID_INPUT', 'broadcast operation needs a UUID');
  return value;
}
/** @param {unknown} value @returns {Actor} */
const actorOf = (value) => isDeepStrictEqual(value, LOCAL_ISSUER) ? LOCAL_ISSUER : holdMember(value);
/** @param {Broadcast} entry @param {Actor} actor */
const issuerOrRecovery = (entry, actor) => 'kind' in actor || isDeepStrictEqual(entry.issuer, actor);
/** @param {Broadcast} entry @returns {Prompt} */
const prompt = ({id, purpose, issuer}) => ({ id, purpose, issuer: 'kind' in issuer ? issuer : { kind: 'agent', ...issuer } });
/** @param {Row} row @param {Member} member */
const matches = (row, member) => row.agentId === member.agentId && isDeepStrictEqual(row.process, member.process);
/** @param {Broadcast} entry */
const openResult = (entry) => ({ id: entry.id, revision: 1, deadline: entry.deadline, snapshot: entry.snapshot });
/** @param {Broadcast} entry */
function broadcastProposal(entry) {
  const { purpose, deadline } = entry;
  return purpose === 'information' ? { purpose, deadline, text: entry.text }
    : { purpose, deadline, scope: entry.scope, exemption: entry.exemption, externalGaps: entry.gaps };
}
/** @param {Broadcast} entry @param {Row|undefined} row */
function recipientView(entry, row) {
  if (!row) throw relayError('NOT_FOUND', 'no broadcast addressed to this incarnation');
  return { ...prompt(entry), revision: entry.revision, deadline: entry.deadline, close: entry.close,
    ...(entry.purpose === 'information' ? { text: entry.text } : { scope: entry.scope }), row };
}
/** @param {string} agentId @param {Row['process']} process @param {Row['source']} source @returns {Row} */
function newRow(agentId, process, source) {
  const route = agentId.startsWith('claude-code:') ? 'unqualified Stop candidate' : 'no broadcast Stop route';
  return { agentId, process, source, route, attemptedAt: null,
    received: null, decision: null, parked: null, quiescent: null, released: null, observation: null, invalidation: null };
}

/** @param {InboxBoundary} core @param {HostOptions & {admission:boolean}} options */
export function createBroadcast({ store, serial, current, commit, clock, processOps }, { admission, host, readRegistry, verify }) {
  /** @type {WeakMap<Row,number>} */
  const verifiedMembership = new WeakMap();
  /** @type {Map<string,{membership:number,ticket:number,revision:number,digest:string|null,unknownAt:number|null}>} */
  const coverageOrder = new Map();
  let coverageTicket = 0;
  /** @param {StrongHold} entry @param {Frame['call']} call */
  const frameFor = (entry, call) => (/** @type {const} */ ({ schema:1, call, id:entry.id, revision:entry.revision,
    host:entry.host, purpose:entry.purpose, scope:entry.scope, configuration:entry.configuration,
    membershipRevision:entry.membershipRevision }));
  /** @param {number} [deadline] */
  const read = async (deadline = monotonicMs() + 1000) => {
    try { return await readRegistry({ clock: monotonicMs, deadline }); }
    catch { return null; }
  };
  /** @param {Actor} actor @param {Awaited<ReturnType<typeof read>>} snapshot @param {number} [deadline] */
  function requireActor(actor, snapshot, deadline = monotonicMs() + 1000) {
    if (!('kind' in actor) && !boundMember(actor, snapshot, processOps, { clock: monotonicMs, deadline })) {
      throw relayError('BINDING_UNCONFIRMED', 'cannot confirm broadcast actor binding');
    }
  }
  /** @param {string} id @param {number} now */
  async function get(id, now) {
    const entry = await current(id, now, isBroadcast);
    if (!isBroadcast(entry)) throw relayError('NOT_FOUND', 'no such broadcast');
    return entry;
  }
  /** @param {Broadcast} entry */
  const save = async (entry) => /** @type {Broadcast} */ ((await commit({entry, changed:true, error:null})).entry);
  /** @param {StrongHold} entry @param {Row} row @param {number} now */
  function remainingHold(entry,row,now) {
    if (!row.process) return null;
    const member = {agentId:row.agentId,process:row.process};
    return store.blockingHolds().find(other => {
      if (other.id === entry.id || other.host !== entry.host || isDeepStrictEqual(other.exemption?.member,member)) return false;
      if (other.purpose === 'quiet-host') {
        return other.expiresAt > now && other.rows.some(candidate => candidate.live !== 'gone'
          && candidate.agentId === member.agentId && isDeepStrictEqual(candidate.process,member.process));
      }
      if (other.purpose === 'shared-subsystem' && entry.purpose === 'shared-subsystem' && other.scope !== entry.scope) return false;
      const candidate = other.rows.find(candidate => matches(candidate,member));
      return candidate ? !candidate.released : other.state === 'active' || other.inventoryUnavailable || other.overflow
        || other.rows.some(candidate => candidate.agentId === member.agentId && candidate.process === null);
    })?.id ?? null;
  }

  /** @param {StrongHold} entry @param {Frame|null} request
   * @param {Record<string,any>|null} reply @param {number} ticket @param {number} now */
  function currentCoverage(entry,request,reply,ticket,now) {
    if (entry.close || !isDeepStrictEqual(request,frameFor(entry,'coverage'))) return null;
    const saved = coverageOrder.get(entry.id);
    const prior = saved?.membership === entry.membershipRevision ? saved : null;
    const evidence = holdFields(reply,'request coverage') && isDeepStrictEqual(reply.request,request)
      && validStrongCoverage(reply.coverage) && reply.coverage.observedAt >= entry.openedAt
      && fresh(reply.coverage.observedAt,now) ? reply.coverage : null;
    const order = {membership:entry.membershipRevision,ticket:Math.max(ticket,prior?.ticket ?? 0)};
    if (!evidence) {
      if (!prior || ticket >= prior.ticket) {
        coverageOrder.set(entry.id,{...order,revision:prior?.revision ?? 0,digest:prior?.digest ?? null,unknownAt:now});
      }
      return null;
    }
    if (prior && evidence.revision < prior.revision) return null;
    const digest = broadcastDigest(evidence);
    if (prior && evidence.revision === prior.revision && digest !== prior.digest) {
      coverageOrder.set(entry.id,{...prior,...order,unknownAt:now});
      return null;
    }
    // A reply can carry a newer HQ revision even if its request started first.
    const unknown = prior && prior.unknownAt !== null && (evidence.revision === prior.revision
      || evidence.observedAt < prior.unknownAt || evidence.observedAt === prior.unknownAt && ticket < prior.ticket);
    coverageOrder.set(entry.id,{...order,revision:evidence.revision,digest,unknownAt:unknown ? prior.unknownAt : null});
    return unknown && evidence.complete ? null : evidence;
  }

  /** @param {StrongHold} entry @param {number} now @param {ReturnType<typeof inventory>} members @param {boolean} coverageCurrent */
  function strongStatus(entry,now,members,coverageCurrent) {
    const live = members.rows.filter(row => row.live === 'alive');
    const rows = entry.rows.map(row => {
      let reason = null;
      if (entry.close) reason = row.released ? null : 'discharge not verified';
      else if (!row.process || !live.some(candidate => candidate.agentId === row.agentId
        && isDeepStrictEqual(candidate.process,row.process))) reason = 'binding unavailable';
      else if (!row.received) reason = 'receipt pending';
      else if (!row.decision) reason = 'decision pending';
      else if (!row.decision.result.accepted) reason = row.decision.result.reason;
      else if (!row.parked) reason = 'request-linked park not verified';
      else if (verifiedMembership.get(row) !== entry.membershipRevision || !row.observation
        || !fresh(row.observation.result.observedAt,now)) reason = row.invalidation?.result.reason ?? 'current fence not verified';
      return { ...row, reason, remainingHoldId:row.released ? remainingHold(entry,row,now) : null };
    });
    const lateJoiners = members.rows.filter(row => row.live !== 'gone' && !entry.rows.some(saved =>
      saved.agentId === row.agentId && isDeepStrictEqual(saved.process,row.process))).map(({agentId,process})=>({agentId,process}));
    const missing = rows.filter(row => row.reason !== null).map(({agentId,process,reason})=>({agentId,process,reason}));
    const allHeld = !entry.close && (!entry.acquisitionEnded || entry.acquiredAt !== null)
      && coverageCurrent && rows.length > 0 && missing.length === 0 && lateJoiners.length === 0
      && !entry.inventoryUnavailable && !entry.overflow && !members.inventoryUnavailable && !members.overflow && entry.gaps.length === 0;
    const verdict = entry.close ? (holdTerminal(entry) ? 'released' : 'release-requested')
      : allHeld ? (entry.purpose === 'save-for-shutdown' ? 'ready-for-shutdown' : 'all-held') : 'incomplete';
    return { ...entry, rows, missing, lateJoiners, issuanceRevision:1, observationTime:now,
      coverageCurrent, currentInventoryUnavailable:members.inventoryUnavailable, currentInventoryOverflow:members.overflow, verdict };
  }

  /** @param {Member} member @param {number} now */
  function pending(member, now) {
    return store.all().filter((entry) => entry.kind === 'hold' && entry.purpose !== 'quiet-host').filter((entry) => entry.state === 'active' && entry.deadline > now
      && entry.rows.some((row) => matches(row, member) && row.received === null));
  }
  /** @param {unknown} value */
  function proposalOf(value) {
    const info = value && typeof value === 'object' && 'purpose' in value && value.purpose === 'information';
    if (!holdFields(value, info ? 'purpose deadline text' : 'purpose deadline scope exemption externalGaps')
      || !isBroadcastPurpose(value.purpose) || !holdTime(value.deadline)) {
      throw relayError('INVALID_INPUT', 'invalid broadcast proposal');
    }
    const purpose = /** @type {import('../../types.js').BroadcastPurpose} */ (value.purpose);
    const deadline = /** @type {number} */ (value.deadline);
    if (purpose === 'information') {
      if (!holdText(value.text)) throw relayError('INVALID_INPUT', 'invalid broadcast text');
      return /** @type {const} */ ({ purpose, deadline, text: /** @type {string} */ (value.text) });
    }
    if (!holdText(value.scope) || !Array.isArray(value.externalGaps)
      || value.externalGaps.length > HOLD_LIMITS.refs || !value.externalGaps.every(holdText)
      || purpose === 'save-for-shutdown' && value.exemption !== null) {
      throw relayError('INVALID_INPUT', 'invalid writer-hold scope, gaps or exemption');
    }
    return { purpose, deadline, scope: /** @type {string} */ (value.scope),
      exemption: holdExemption(value.exemption), externalGaps: /** @type {string[]} */ (value.externalGaps) };
  }
  /** @param {import('../../types.js').Entry|null} entry @param {Actor} actor @param {ReturnType<typeof proposalOf>} proposal */
  function existingOpen(entry, actor, proposal) {
    if (!entry) return null;
    if (!isBroadcast(entry) || !isDeepStrictEqual(entry.issuer, actor) || !isDeepStrictEqual(broadcastProposal(entry), proposal)) {
      throw relayError('ID_CONFLICT', 'request ID already names different content');
    }
    return openResult(entry);
  }
  /** @param {Actor} actor @param {string} id @param {(entry:Broadcast,member:Member,now:number)=>Promise<unknown>|unknown} fn */
  async function onRecipient(actor, id, fn) {
    if ('kind' in actor) throw relayError('FORBIDDEN', 'operation requires the bound recipient');
    requireActor(actor, await read());
    return serial(async (now) => fn(await get(id, now), actor, now));
  }

  return {
    /** @param {Record<string,any>} input */
    async open(input) {
      if (!admission) throw relayError('ADMISSION_DISABLED', 'broadcast admission is disabled');
      const actor = actorOf(input.actor), id = idOf(input.id), proposal = proposalOf(input.proposal);
      const { purpose, deadline } = proposal;
      const first = await read();
      requireActor(actor, first);
      const duplicate = await serial(() => existingOpen(store.get(id), actor, proposal));
      if (duplicate) return duplicate;
      if (deadline <= clock()) throw relayError('INVALID_INPUT', 'deadline must be in the future');

      let configuration = null, snapshot = first;
      if (purpose !== 'information') {
        const request = /** @type {const} */ ({ schema: 1, call: 'authorize', id, revision: 0, host, purpose,
          issuer: actor, deadline, scope: proposal.scope, exemption: proposal.exemption, externalGaps: proposal.externalGaps });
        const reply = await verify(request);
        if (!reply || !isDeepStrictEqual(reply.request, request)) throw relayError('VERIFIER_UNAVAILABLE', 'writer-hold authorization is unavailable');
        if (reply.authorized !== true) throw relayError('FORBIDDEN', 'writer-hold authorization was denied');
        if (!holdText(reply.configuration)) throw relayError('VERIFIER_UNAVAILABLE', 'writer-hold configuration is unavailable');
        configuration = /** @type {string} */ (reply.configuration);
        snapshot = await read();
        requireActor(actor, snapshot);
        if (proposal.exemption) requireActor(proposal.exemption.member, snapshot);
      }
      const members = inventory(snapshot, processOps, { clock: monotonicMs, deadline: monotonicMs() + 1000 }, 'issuance',
        purpose === 'information' ? null : proposal.exemption?.member);
      const rows = members.rows.filter(row => row.live !== 'gone')
        .map(row => newRow(row.agentId,row.process,'issuance'));
      if (purpose !== 'information' && (rows.length > STRONG_HOLD_LIMITS.rows || members.overflow)) {
        throw relayError('HOLD_CAPACITY', 'writer-hold cohort exceeds bounded capacity');
      }
      // Release is verified row by row, so a cohort Relay cannot read or bind could never settle.
      if (purpose !== 'information' && (members.inventoryUnavailable || rows.some(row => row.process === null))) {
        throw relayError('HOLD_CAPACITY', 'writer-hold cohort includes a session without a verifiable binding');
      }
      return serial(async (now) => {
        const prior = existingOpen(store.get(id), actor, proposal);
        if (prior) return prior;
        if (deadline <= now) throw relayError('ACQUISITION_EXPIRED', 'authorization completed after the deadline');
        /** @type {Omit<import('../../types.js').BroadcastFrame,'gaps'>} */
        const frame = { schema: 1, kind: 'hold', state: 'active', id, issuer: actor, host,
          openedAt: now, deadline, revision: 1, membershipRevision: 1, close: null, rows, seq: null, updatedAt: now,
          snapshot: snapshot ? `${snapshot.generation}:${snapshot.revision}` : null,
          overflow: members.overflow, inventoryUnavailable: members.inventoryUnavailable,
          log: [{ seq: null, at: now, state: 'active', cause: 'open' }] };
        /** @type {Broadcast} */
        const entry = purpose === 'information' ? { ...frame, purpose, text: proposal.text, gaps: [] }
          : { ...frame, purpose, scope: proposal.scope, exemption: proposal.exemption, gaps: proposal.externalGaps,
            acquisitionEnded: false, acquiredAt: null, configuration: /** @type {string} */ (configuration) };
        return openResult(await save(applyHoldClock(entry, now).entry));
      });
    },
    /** @param {Record<string,any>} input */
    lookup: async (input) => {
      const actor = holdMember(input.actor);
      requireActor(actor, await read());
      return serial(now => ({ broadcasts: pending(actor, now).map(prompt) }));
    },
    /** @param {Record<string,any>} input */
    read: (input) => onRecipient(actorOf(input.actor), idOf(input.id), (entry, member) =>
      recipientView(entry, entry.rows.find(row => matches(row, member)))),
    /** @param {Record<string,any>} input */
    received: (input) => onRecipient(actorOf(input.actor), idOf(input.id), async (entry, member, now) => {
      const result = receiveBroadcast(entry, member, input.revision, idOf(input.operationId), now);
      await commit(result);
      return result.result;
    }),
    /** @param {Record<string,any>} input */
    decide: (input) => onRecipient(actorOf(input.actor), idOf(input.id), async (entry, member, now) => {
      if (entry.purpose === 'information') throw relayError('UNSUPPORTED_ROUTE', 'information does not request decisions');
      const operationId = idOf(input.operationId), receiptId = idOf(input.receiptId);
      const accepted = input.decision === 'accept';
      if (accepted ? input.reason !== null : input.decision !== 'decline' || !holdText(input.reason)) {
        throw relayError('INVALID_INPUT', 'an acceptance has no reason and a decline needs a reason');
      }
      const index = broadcastRowIndex(entry, member), row = entry.rows[index];
      if (row?.received?.operationId !== receiptId) throw relayError('FORBIDDEN', 'decision does not name this recipient receipt');
      const result = { accepted, reason: accepted ? null : input.reason };
      const digest = broadcastDigest(['decision', entry.id, receiptId, input.revision, result]);
      if (row.decision?.operationId === operationId && row.decision.digest === digest) return row.decision.result;
      requireBroadcastAcquisition(entry, input.revision, now);
      if (row.decision || row.received.operationId === operationId) throw relayError('HOLD_CONFLICT', 'decision or operation ID already recorded');
      await save(updateBroadcast(entry, now, 'decision', { rows: entry.rows.with(index, {
        ...row, decision: {operationId, digest, at: now, revision: entry.revision, result},
      }) }));
      return result;
    }),
    /** @param {Record<string,any>} input */
    async status(input) {
      const actor = actorOf(input.actor), id = idOf(input.id);
      let snapshot = await read();
      requireActor(actor, snapshot);
      const basis = await serial(now => get(id,now));
      const aggregate = issuerOrRecovery(basis, actor);
      if (!aggregate) return recipientView(basis, 'kind' in actor ? undefined : basis.rows.find(row => matches(row,actor)));
      const request = basis.purpose === 'information' || basis.close ? null : frameFor(basis,'coverage');
      const ticket = ++coverageTicket;
      const coverage = request ? await verify(request) : null;
      if (request) {
        snapshot = await read();
        requireActor(actor,snapshot);
      }
      return serial(async (now) => {
        const entry = await get(id, now);
        const members = inventory(snapshot, processOps, { clock:monotonicMs, deadline:monotonicMs()+1000 },
          'entrant', entry.purpose === 'information' ? null : entry.exemption?.member);
        if (entry.purpose !== 'information') {
          const evidence = currentCoverage(entry,request,coverage,ticket,now);
          const coverageCurrent = evidence?.complete === true;
          const status = strongStatus(entry,now,members,coverageCurrent);
          const acquired = entry.acquiredAt === null && (status.verdict === 'all-held' || status.verdict === 'ready-for-shutdown');
          if (acquired && now < entry.deadline) {
            const {seq,updatedAt,log} = await save(updateBroadcast(entry,now,'acquired',{acquiredAt:now}));
            return {...status,seq,updatedAt,log,acquiredAt:now,coverage:evidence};
          }
          return {...status,coverage:evidence};
        }
        const lateJoiners = members.rows.filter(row => row.live !== 'gone' && !entry.rows.some(saved =>
          saved.agentId === row.agentId && isDeepStrictEqual(saved.process,row.process))).map(({agentId,process})=>({agentId,process}));
        return {...entry,lateJoiners,currentInventoryUnavailable:members.inventoryUnavailable,
          missing:entry.rows.filter(row=>!row.received).map(row=>row.agentId),
          verdict:entry.close?.reason==='received' && !entry.inventoryUnavailable && !entry.overflow ? 'delivered' : 'incomplete'};
      });
    },
    /** @param {Record<string,any>} input */
    async close(input) {
      const actor = actorOf(input.actor), id = idOf(input.id), operationId = idOf(input.operationId);
      if (!('kind' in actor)) requireActor(actor, await read());
      return serial(async (now) => {
        const entry = await get(id, now);
        const result = closeBroadcast(entry, actor, input.revision, operationId, now);
        await commit(result);
        coverageOrder.delete(id);
        return { id, close: result.entry.close };
      });
    },
    /** @param {Record<string,any>} input */
    async check(input) {
      const actor = actorOf(input.actor), id = idOf(input.id), operationId = idOf(input.operationId);
      if (!('kind' in actor)) requireActor(actor, await read());
      const planned = await serial(async (now) => {
        const entry = await get(id, now);
        if (entry.purpose === 'information') throw relayError('UNSUPPORTED_ROUTE','information has no fence to check');
        const recipient = input.recipient === null ? actor : holdMember(input.recipient);
        if ('kind' in recipient || !isDeepStrictEqual(actor,recipient) && !issuerOrRecovery(entry,actor)) {
          throw relayError('FORBIDDEN','check requires the recipient, issuer or local recovery');
        }
        const index = broadcastRowIndex(entry,recipient);
        if (index < 0) throw relayError('NOT_FOUND','no broadcast row for this incarnation');
        const row = entry.rows[index];
        const replay = replayCheck(row,actor,operationId,input.revision);
        if (!replay && entry.revision !== input.revision) throw relayError('STALE_HOLD','broadcast lifecycle revision changed');
        return {entry,row,index,recipient:/** @type {Member} */ ({agentId:row.agentId,process:row.process}),replay};
      });
      const {entry,row,index,recipient,replay} = planned;
      if (replay) return {id,recipient,...replay};
      const request = {...frameFor(entry,'observe'),recipient,permitted:entry.close ? 'discharge' : 'acquire'};
      const reply = await verify(request);
      return serial(async (now) => {
        const hold = await get(id,now);
        if (hold.purpose === 'information' || hold.revision !== entry.revision
          || hold.membershipRevision !== entry.membershipRevision || hold.configuration !== entry.configuration
          || broadcastRowIndex(hold,recipient) !== index) throw relayError('STALE_HOLD','writer hold changed during verification');
        const latest = hold.rows[index];
        const duplicate = replayCheck(latest,actor,operationId,input.revision);
        if (duplicate) return {id,recipient,...duplicate};
        if (latest.received !== row.received || latest.decision !== row.decision) {
          throw relayError('STALE_HOLD','recipient decision changed during verification');
        }
        const result = applyObservation({hold,row:latest,previous:row,actor,operationId,now,request,reply});
        if (result.row !== latest) {
          await save(updateBroadcast(hold,now,'check',{rows:hold.rows.with(index,result.row)}));
        }
        if (result.outcome === 'quiescent') verifiedMembership.set(result.row,hold.membershipRevision);
        return {id,recipient,outcome:result.outcome,observation:result.observation};
      });
    },
    /** @param {Record<string,any>} input */
    async enter(input) {
      const member = holdMember(input.actor), id = idOf(input.id);
      requireActor(member,await read());
      return serial(async (now) => {
        const entry = await get(id,now);
        if (entry.purpose === 'information') throw relayError('UNSUPPORTED_ROUTE','information has no admission fence');
        if (entry.scope !== input.scope || entry.revision !== input.revision || entry.close) {
          throw relayError('STALE_HOLD','writer scope or lifecycle revision changed');
        }
        const {acquisitionEnded} = entry;
        if (isDeepStrictEqual(entry.exemption?.member,member)) {
          return {id,registered:false,exempt:true,membershipRevision:entry.membershipRevision,acquisitionEnded};
        }
        if (broadcastRowIndex(entry,member) >= 0) {
          return {id,registered:true,membershipRevision:entry.membershipRevision,acquisitionEnded};
        }
        if (entry.rows.length >= STRONG_HOLD_LIMITS.rows) {
          if (!entry.overflow) await save(updateBroadcast(entry,now,'entry-overflow',{overflow:true}));
          throw relayError('HOLD_CAPACITY','entrant cannot be recorded; keep the scope fenced');
        }
        const membershipRevision = entry.membershipRevision + 1;
        const row = newRow(member.agentId,member.process,'entrant');
        await save(updateBroadcast(entry,now,'entrant',{membershipRevision,rows:[...entry.rows,row]}));
        return {id,registered:true,membershipRevision,acquisitionEnded};
      });
    },
    /** @param {Member} actor @param {number} deadline @param {number} limit @param {Set<string>} [exclude] */
    async attempt(actor, deadline, limit, exclude = new Set()) {
      if (!actor.agentId.startsWith('claude-code:') || monotonicMs() >= deadline || limit === 0) return [];
      requireActor(actor, await read(deadline), deadline);
      return serial(async (now) => {
        /** @type {Prompt[]} */ const results = [];
        for (const entry of pending(actor, now)) {
          if (results.length >= limit || monotonicMs() >= deadline) break;
          if (exclude.has(entry.id)) continue;
          const index = broadcastRowIndex(entry, actor);
          const rows = entry.rows.with(index, {...entry.rows[index], attemptedAt: now});
          await save(updateBroadcast(entry, now, 'attempt', { rows }));
          results.push(prompt(entry));
        }
        return results;
      });
    },
  };
}
