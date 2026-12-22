// @ts-check
// Quiet-host operations share the inbox commit chain and do policy probes outside it.
import { isDeepStrictEqual } from 'node:util';
import { relayError } from '../../protocol.js';
import { isUuid } from '../../interaction/shape.js';
import { HOLD_LIMITS, LOCAL_ISSUER, holdExemption, holdMember, holdTime, makeHold, updateHold, closeHold } from '../../interaction/hold.js';
import { isAddressedAgentId } from '../../identity/addressed.js';
import { containedBy, ASSUMPTION, launchStatus, releaseOutcome, rowStatus, verdict } from './status.js';
import { holdWait } from './wait.js';
import { boundMember, inventory, liveness, matches } from './membership.js';
import { createLaunches } from './launches.js';

/** @typedef {import('../../types.js').HoldEntry} Hold */
/** @typedef {import('../../types.js').AddressedActor} Actor */
/** @typedef {import('./verifier.js').Request} Request */
/** @typedef {{host:string, verify:import('./verifier.js').Verify, readRegistry:(timing:import('../../types.js').Deadline)=>Promise<import('../../types.js').Snapshot|null>}} QuietHostOptions */
/** @typedef {{store:Pick<Awaited<ReturnType<typeof import('../../interaction/store.js').loadStore>>['store'],'get'|'activeHolds'|'blockingHolds'|'openLaunches'>,
 * serial:<T>(fn:(now:number)=>T|Promise<T>)=>Promise<T>,
 * current:(id:string,now:number,visible:(entry:import('../../types.js').Entry|null)=>boolean)=>Promise<import('../../types.js').Entry|null>,
 * commit:(result:import('../../types.js').Result)=>Promise<{entry:import('../../types.js').Entry,error:import('../../types.js').Refusal|null}>,
 * subscribe:(fn:(event:import('../../types.js').InboxEvent)=>void)=>()=>void,
 * processOps:Pick<import('../../types.js').ProcessOps,'probe'>, clock:()=>number}} InboxBoundary */

export { holdVerifier } from './verifier.js';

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
export function createQuietHost({ store, serial, current, commit, subscribe, processOps, clock }, { host, verify, readRegistry }) {
  const read = async () => {
    try { return await readRegistry({ deadline: performance.now() + 1000 }); }
    catch { return null; }
  };
  /** @param {string} id @param {number} now */
  async function get(id, now) {
    const entry = await current(id, now, (e) => e?.kind === 'hold' && e.purpose === 'quiet-host');
    if (entry?.kind !== 'hold' || entry.purpose !== 'quiet-host') throw relayError('NOT_FOUND', 'no such quiet-host request');
    return entry;
  }
  /** @param {Hold} entry */
  async function save(entry) {
    if (entry.state === 'active' && entry.acquiredAt === null) {
      const acquiredAt = verdict(entry, store.openLaunches()) === 'all quiet' && entry.updatedAt <= entry.deadline ? entry.updatedAt : null;
      entry = { ...entry, acquiredAt, deadlineMissed: entry.deadlineMissed || (acquiredAt === null && entry.updatedAt >= entry.deadline) };
    }
    return /** @type {Hold} */ ((await commit({ entry, changed: true, error: null })).entry);
  }
  // Runs inside a serial step after a launch change (docs/holds.md, "Launch admission"):
  // the clock closes an expired hold first, then every hold still active is re-saved, so recorded
  // verdicts, acquiredAt and watch pushes follow the launches.
  /** @param {number} now */
  async function touchHolds(now) {
    for (const hold of store.activeHolds()) {
      const entry = await current(hold.id, now, (e) => e?.kind === 'hold' && e.purpose === 'quiet-host');
      if (entry?.kind === 'hold' && entry.purpose === 'quiet-host' && entry.state === 'active') await save(updateHold(entry, now, 'launches', {}));
    }
  }
  const launches = createLaunches({ store, serial, commit, processOps, touchHolds });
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
  /** @typedef {import('../../types.js').HoldRow} Row */
  /** @typedef {import('../../types.js').PeerMember} Member */
  const recoveredAt = clock();
  const verdicts = new Map(store.activeHolds().map((hold) => [hold.id, { verdict: verdict(hold, store.openLaunches()), since: recoveredAt }]));
  subscribe((event) => {
    if (event.type !== 'entry' || event.entry.kind !== 'hold' || event.entry.purpose !== 'quiet-host') return;
    const hold = event.entry;
    if (hold.close) { verdicts.delete(hold.id); return; }
    const state = verdict(hold, store.openLaunches());
    if (verdicts.get(hold.id)?.verdict !== state) verdicts.set(hold.id, { verdict: state, since: hold.updatedAt });
  });
  /** @type {Map<string,{count:number,timer:NodeJS.Timeout,running:boolean}>} */
  const watches = new Map();
  /** @param {Hold} hold @param {Actor} actor */
  const aggregate = (hold, actor) => 'kind' in actor || isDeepStrictEqual(actor, hold.exemption?.member);
  /** @param {Hold} hold @param {Member} actor */
  const rowFor = (hold, actor) => hold.rows.find((row) => matches(row, actor));
  /** @param {Actor} actor @param {Awaited<ReturnType<typeof read>>} snapshot */
  function bound(actor, snapshot) {
    return 'kind' in actor || boundMember(actor, snapshot, processOps, { deadline: performance.now() + 1000 });
  }
  /** @param {Hold} hold @param {Member} member @param {Row|undefined} row */
  function exempted(hold, member, row) {
    const exempt = hold.exemption?.member;
    if (!exempt) return false;
    return isDeepStrictEqual(exempt, member) || Boolean(row && isDeepStrictEqual(exempt, containedBy(hold, row)));
  }
  /** @param {Hold} hold @param {Row} row */
  function overlap(hold, row) {
    if (!row.process) return null;
    const member = { agentId: row.agentId, process: row.process };
    return store.blockingHolds().find((other) => {
      if (other.id === hold.id || other.host !== hold.host) return false;
      if (other.purpose === 'quiet-host') {
        return other.expiresAt > clock() && other.rows.some((candidate) => matches(candidate, member)
          && candidate.live !== 'gone' && !exempted(other, member, candidate));
      }
      if (isDeepStrictEqual(other.exemption?.member, member)) return false;
      const exact = other.rows.find((candidate) => candidate.agentId === member.agentId
        && isDeepStrictEqual(candidate.process, member.process));
      return exact ? exact.released === null : other.state === 'active' || other.overflow || other.inventoryUnavailable
        || other.rows.some((candidate) => candidate.agentId === member.agentId && candidate.process === null);
    })?.id ?? null;
  }
  /** @param {Hold} hold @param {Actor} actor */
  function view(hold, actor) {
    const rowView = (/** @type {Row} */ row) => {
      const overlapping = hold.close ? overlap(hold, row) : null;
      const outcome = releaseOutcome(hold, row, overlapping);
      return { ...row, ...rowStatus(hold, row), release: outcome,
        withheld: outcome === 'released with continuation withheld' ? overlapping ?? row.observation?.withheld : null };
    };
    const common = { id: hold.id, revision: hold.revision, expiresAt: hold.expiresAt, close: hold.close };
    if (!aggregate(hold, actor)) {
      const row = 'kind' in actor ? undefined : rowFor(hold, actor);
      if (!row) throw relayError('FORBIDDEN', 'no quiet-host row for this incarnation');
      return { ...common, row: rowView(row) };
    }
    // A closed hold never withheld the launches open now; they are not its business.
    const launched = hold.close ? [] : store.openLaunches();
    const state = verdict(hold, launched);
    const rows = hold.rows.map(rowView);
    const knownInventory = !hold.overflow && !hold.inventoryUnavailable;
    return { ...common, verdict: state, verdictSince: hold.close ? Math.max(recoveredAt, hold.close.at) : verdicts.get(hold.id)?.since ?? recoveredAt, snapshot: hold.snapshot,
      issuer: hold.issuer, exemption: hold.exemption, exemptLive: hold.exemptLive, deadline: hold.deadline, assumption: ASSUMPTION,
      deadlineMissed: hold.deadlineMissed || (hold.acquiredAt === null && clock() >= hold.deadline),
      coverage: hold.coverage, gaps: hold.gaps, inventoryUnavailable: hold.inventoryUnavailable, overflow: hold.overflow, rows,
      launches: launched.map((l) => ({ id: l.id, label: l.label, enteredAt: l.enteredAt, live: l.live, ...launchStatus(l) })),
      release: hold.close ? { requested: true,
        allDischarged: knownInventory && rows.every((r) => r.live === 'gone' || r.observation?.discharged === true),
        allContinued: knownInventory && rows.every((r) => ['nothing owed','continued','continued after a human prompt'].includes(r.release ?? '')),
      } : null };
  }

  let inventorySequence = 0;
  // Keyed by the stored entry itself: a save replaces it, and `seq` then refuses the older snapshots.
  /** @type {WeakMap<Hold,number>} */
  const lastInventory = new WeakMap();
  /** @param {Hold} entry @param {Awaited<ReturnType<typeof read>>} snapshot */
  function membership(entry, snapshot) {
    const timing = { deadline: performance.now() + 1000 };
    const found = inventory(snapshot, processOps, timing, 'entrant', entry.exemption?.member);
    const rows = entry.rows.map((row) => {
      const present = found.rows.find((r) => r.agentId === row.agentId && isDeepStrictEqual(r.process, row.process));
      const live = present?.live ?? liveness(row.process, processOps, timing);
      const root = present ? present.root : row.root;
      const waits = row.waits.filter((wait) => liveness(wait.process, processOps, timing) !== 'gone');
      if (row.live === live && isDeepStrictEqual(root, row.root) && waits.length === row.waits.length) return row;
      return { ...row, live, root, waits };
    });
    let overflow = entry.overflow || found.overflow;
    if (entry.state === 'active') for (const candidate of found.rows) {
      if (rows.some((row) => row.agentId === candidate.agentId && isDeepStrictEqual(row.process, candidate.process))) continue;
      if (rows.length === HOLD_LIMITS.rows) { overflow = true; break; }
      rows.push(candidate);
    }
    const exemptLive = entry.exemption ? liveness(entry.exemption.member.process, processOps, timing) : null;
    return { rows, overflow, exemptLive, inventoryUnavailable: entry.state === 'closed' ? entry.inventoryUnavailable : snapshot === null };
  }
  /** @param {Hold} before @param {ReturnType<typeof membership>} patch @param {number} sequence @param {number} now */
  async function reconcile(before, patch, sequence, now) {
    const entry = await get(before.id, now);
    if (entry.seq !== before.seq || (lastInventory.get(entry) ?? -1) > sequence) return entry;
    lastInventory.set(entry, sequence);
    if (entry.overflow === patch.overflow && entry.inventoryUnavailable === patch.inventoryUnavailable && entry.exemptLive === patch.exemptLive
      && isDeepStrictEqual(entry.rows, patch.rows)) return entry;
    return save(updateHold(entry, now, 'membership', patch));
  }
  /** @param {Hold} before @param {Row} row */
  async function inspect(before, row) {
    if (row.live === 'gone' || !row.process) return;
    const member = { agentId: row.agentId, process: row.process };
    const reply = await verify(frame('observe', before.id, before.revision,
      { member, root: row.root, waits: row.waits, slots: before.close ? ['ended','discharged','continued'] : ['fenced','load','stopped','ended','root'],
        evidenceRevision: row.observation?.revision ?? 0 }));
    return serial(async (now) => {
      const entry = await get(before.id, now);
      const held = rowFor(entry, member);
      if (entry.revision !== before.revision || !held || held.live !== row.live || held.waited !== row.waited || held.woke !== row.woke
        || !isDeepStrictEqual(held.root, row.root) || !isDeepStrictEqual(held.waits, row.waits)) return;
      const observation = /** @type {Row['observation']} */ (reply?.observation ? { ...reply.observation } : null);
      const prior = held.observation;
      let updated = held;
      if (!observation) {
        if (prior !== row.observation) return;
        updated = { ...held, unavailable: true };
      } else {
        if (prior && observation.revision < prior.revision) return;
        if (entry.close) {
          if (observation.continued && (!held.waited && !prior?.stopped || overlap(entry, held))) return;
          Object.assign(observation, { fenced: prior?.fenced ?? null, load: prior?.load ?? null,
            stopped: prior?.stopped ?? false, root: prior?.root ?? null });
        } else if (observation.discharged || observation.continued || observation.withheld) return;
        const next = { ...observation, refs: observation.refs.length ? observation.refs : prior?.refs ?? [],
          stopped: Boolean(prior?.stopped || observation.stopped),
          discharged: Boolean(prior?.discharged || observation.discharged),
          continued: prior?.continued ?? observation.continued };
        if (prior && next.revision === prior.revision && !isDeepStrictEqual(prior, next)) return;
        updated = { ...held, observation: next, unavailable: false };
      }
      if (!isDeepStrictEqual(held, updated)) await save(updateHold(entry, now, 'observe', { rows: entry.rows.map((r) => r === held ? updated : r) }));
    });
  }
  /** @param {Hold} entry */
  async function refresh(entry) {
    const reply = await verify(frame('coverage', entry.id, entry.revision));
    entry = await serial(async (now) => {
      const current = await get(entry.id, now);
      if (current.seq !== entry.seq || current.close) return current;
      const coverage = reply?.coverage ?? null;
      return isDeepStrictEqual(current.coverage, coverage) ? current : save(updateHold(current, now, 'coverage', { coverage }));
    });
    // Four observations at a time fit the verifier's child limit.
    for (let offset = 0; offset < entry.rows.length; offset += 4) {
      await Promise.all(entry.rows.slice(offset, offset + 4).map((row) => inspect(entry, row)));
    }
  }
  /** @param {string} id */
  async function reconcileOne(id) {
    await launches.refresh();
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = await serial((now) => get(id, now));
      const sequence = ++inventorySequence;
      const snapshot = await read(), patch = membership(before, snapshot);
      const entry = await serial(async (now) => {
        const current = await get(id, now);
        return current.seq !== before.seq || (lastInventory.get(current) ?? -1) > sequence
          ? null : reconcile(before, patch, sequence, now);
      });
      if (entry) return { snapshot, entry };
    }
    throw relayError('LOOKUP_CHANGED', 'quiet-host lifecycle or membership changed during reconciliation');
  }
  /** @param {string} id @param {Actor} actor @param {boolean} verified */
  async function status(id, actor, verified) {
    const { snapshot, entry } = await reconcileOne(id);
    if (!bound(actor, snapshot)) fail('FORBIDDEN', 'quiet-host binding cannot be confirmed');
    if (verified) {
      if (!aggregate(entry, actor)) fail('FORBIDDEN', 'verified status requires aggregate authority');
      await refresh(entry);
    }
    return serial(async (now) => view(await get(id, now), actor));
  }
  /** @param {string} id */
  async function poll(id) {
    if (store.get(id)?.state === 'closed') return;
    const { entry } = await reconcileOne(id);
    if (entry.close) return;
    const rows = entry.rows.filter((row) => ['busy','unfenced'].includes(rowStatus(entry, row).state));
    for (let offset = 0; offset < rows.length; offset += 4) await Promise.all(rows.slice(offset, offset + 4).map((row) => inspect(entry, row)));
  }

  const waits = holdWait({ serial, subscribe, processOps, get, save, authorize: async (actor) => {
    if (!bound(actor, await read())) fail('FORBIDDEN', 'quiet-host wait binding cannot be confirmed');
  } });
  /** @param {{actor:unknown,id:unknown,attachmentId:unknown,process:unknown}} input */
  function attachment(input) {
    return { actor: holdMember(input.actor), id: requestId(input.id), attachmentId: requestId(input.attachmentId),
      process: /** @type {import('../../types.js').Handle} */ (input.process) };
  }
  return {
    // Startup: finish a hold re-save that a restart or a failed write interrupted.
    recover: () => serial((now) => touchHolds(now)),
    enter: launches.enter,
    leave: launches.leave,
    refresh: launches.refresh,
    /** @param {Parameters<typeof attachment>[0]} input @param {Parameters<typeof waits.attach>[1]} push */
    wait: (input, push) => waits.attach(attachment(input), push),
    /** @param {Parameters<typeof attachment>[0] & {releasedRevision?:number}} input */
    detach: (input) => waits.detach(attachment(input), input.releasedRevision === undefined ? undefined : expiry(input.releasedRevision)),
    /** @param {unknown} agentId */
    async lookup(agentId) {
      if (!isAddressedAgentId(agentId)) fail('INVALID_INPUT', 'lookup needs a registry agent ID');
      const id = /** @type {string} */ (agentId);
      if (store.activeHolds().length) await launches.refresh();
      for (let i = 0; i < 2; i++) {
        const active = await serial((now) => store.activeHolds().filter((hold) => hold.state === 'active' && hold.expiresAt > now));
        if (!active.length) return { obligations: [] };
        const sequence = ++inventorySequence;
        const snapshot = await read();
        const agent = snapshot?.agents[id];
        if (!agent || !agent.process) fail('BINDING_UNCONFIRMED', 'guard lookup has no exact registry binding');
        const actor = holdMember({ agentId: id, process: agent?.process });
        if (!bound(actor, snapshot)) fail('BINDING_UNCONFIRMED', 'guard lookup cannot verify the binding');
        const patches = new Map(active.map((hold) => [hold.id, membership(hold, snapshot)]));
        const result = await serial(async (now) => {
          const current = store.activeHolds().filter((hold) => hold.state === 'active' && hold.expiresAt > now);
          if (current.some((hold) => !patches.has(hold.id) || (lastInventory.get(hold) ?? -1) > sequence || !active.some((before) => before.id === hold.id && before.seq === hold.seq))) return null;
          const obligations = [];
          for (const candidate of current) {
            const hold = await reconcile(candidate, /** @type {ReturnType<typeof membership>} */ (patches.get(candidate.id)), sequence, now);
            const row = rowFor(hold, actor);
            if (exempted(hold, actor, row)) continue;
            if (!row) fail('CAPACITY', 'quiet-host cannot record another binding');
            if (hold.state === 'active' && hold.expiresAt > clock()) obligations.push({ id: hold.id, expiresAt: hold.expiresAt });
          }
          return { obligations };
        });
        if (result) return result;
      }
      throw relayError('LOOKUP_CHANGED', 'quiet-host requests changed during lookup');
    },
    /** @param {{actor:unknown,id:unknown,verified?:boolean}} input */
    status: (input) => status(requestId(input.id), actorOf(input.actor), input.verified === true),
    /** @param {{actor:unknown,id:unknown}} input @param {(value:ReturnType<typeof view>)=>void} send @param {()=>void} lost */
    async watch(input, send, lost) {
      const id = requestId(input.id), actor = actorOf(input.actor);
      const initial = await status(id, actor, false);
      if (!('rows' in initial)) fail('FORBIDDEN', 'watch requires aggregate authority');
      let active = true, delivery = Promise.resolve();
      const registration = await serial(async (now) => {
        const latest = await get(id, now);
        const dispose = subscribe((event) => {
          if (event.type !== 'entry' || event.entry.kind !== 'hold' || event.entry.purpose !== 'quiet-host' || event.entry.id !== id) return;
          const entry = event.entry;
          delivery = delivery.then(async () => {
            if (!active) return;
            if (!('kind' in actor) && !bound(actor, await read())) throw relayError('FORBIDDEN', 'watch binding lost');
            if (active) send(view(entry, actor));
          }).catch(() => { if (active) lost(); });
        });
        send(view(latest, actor));
        return { dispose, seq: latest.seq ?? 0 };
      });
      let watch = watches.get(id);
      if (!watch) {
        const timer = setInterval(() => {
          const current = watches.get(id);
          if (!current || current.running) return;
          current.running = true;
          void poll(id).catch(() => {}).finally(() => { current.running = false; });
        }, 1000);
        watch = { timer, running: false, count: 0 };
        watches.set(id, watch);
      }
      watch.count++;
      return { seq: registration.seq, unsubscribe: () => {
        if (!active) return;
        active = false;
        registration.dispose();
        const current = watches.get(id);
        if (current && --current.count === 0) { clearInterval(current.timer); watches.delete(id); }
      } };
    },
    /** @param {{actor:unknown,id:unknown}} input @param {boolean} receipt */
    async memberEvent(input, receipt) {
      const id = requestId(input.id), actor = actorOf(input.actor);
      if ('kind' in actor) throw relayError('FORBIDDEN', 'recipient event requires a bound agent');
      if (!bound(actor, await read())) fail('FORBIDDEN', 'quiet-host binding cannot be confirmed');
      const before = await serial(async (now) => {
        const entry = await get(id, now);
        const row = rowFor(entry, actor);
        if (!row) throw relayError('FORBIDDEN', 'no quiet-host row for this incarnation');
        if (receipt && !entry.close && row.receivedAt === null) return save(updateHold(entry, now, 'received', {
          rows: entry.rows.map((r) => r === row ? { ...r, receivedAt: now } : r),
        }));
        return entry;
      });
      const row = rowFor(before, actor);
      if (!receipt && row) await inspect(before, row);
      return serial(async (now) => view(await get(id, now), actor));
    },
    /** @param {{actor:unknown,id:unknown,deadline:unknown,expiresAt:unknown,exemption:unknown}} input */
    async open(input) {
      const actor = actorOf(input.actor);
      localOnly(actor);
      const id = requestId(input.id), deadline = expiry(input.deadline), expiresAt = expiry(input.expiresAt);
      const exemption = holdExemption(input.exemption);
      const p = { deadline, expiresAt, exemption };
      const seen = await serial(() => store.get(id));
      if (seen?.kind === 'hold' && seen.purpose === 'quiet-host') return replayOpen(seen, p);
      if (seen) fail('ID_CONFLICT', 'request ID already used by the inbox');
      if (deadline < clock() || expiresAt < deadline || expiresAt <= clock()) fail('INVALID_INPUT', 'quiet-host deadline and expiry must be in order and in the future');
      await authorize(frame('authorize', id, 0, { operationId: id, issuer: actor, ...p, releaser: exemption?.releaser ? exemption.member : null }));
      const [snapshot, reply] = await Promise.all([read(), verify(frame('coverage', id, 1))]);
      const timing = { deadline: performance.now() + 1000 };
      if (exemption && !boundMember(exemption.member, snapshot, processOps, timing)) {
        fail('BINDING_UNCONFIRMED', 'cannot verify the exempt session');
      }
      const members = inventory(snapshot, processOps, timing, 'issuance', exemption?.member);
      await launches.refresh();
      return serial(async (now) => {
        const prior = store.get(id);
        if (prior?.kind === 'hold' && prior.purpose === 'quiet-host') return replayOpen(prior, p);
        if (prior) fail('ID_CONFLICT', 'request ID already used by the inbox');
        if (now >= expiresAt) fail('STALE_HOLD', 'authorization completed after expiry');
        const entry = makeHold({ id, host, openedAt: now, ...p,
          snapshot: snapshot ? `${snapshot.generation}:${snapshot.revision}` : null, rows: members.rows });
        return opened(await save({ ...entry, deadlineMissed: now > deadline, coverage: reply?.coverage ?? null,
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
      const live = bound(actor, snapshot);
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
