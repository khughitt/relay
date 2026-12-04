// @ts-check
// The addressed pilot's verdicts, scenario tables and Claude Code fixture helpers. The per-hook trace
// imports this module, so it loads no relay service, live-harness or probe CLI code.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const permissionMode = 'default';
/** @typedef {{tool:'Bash', input:{command:string, description:string}} | {text:string} | {error:number}} StubReply */
function need(/** @type {unknown} */ ok, /** @type {string} */ message) { if (!ok) throw new Error(message); }

/** @param {unknown} value @param {string} expected */
/** @returns {boolean} */
function contains(value, expected) {
  if (typeof value === 'string') return value.includes(expected);
  return value !== null && typeof value === 'object' && Object.values(value).some((part) => contains(part, expected));
}

/** @param {{pausedAt:number, submitted:any, stops:any[], requests:any[], received:any, answered:any, consumed:any, replayed:any}} facts */
export function judgeAddressed({ pausedAt, submitted, stops, requests, received, answered, consumed, replayed }) {
  const question = submitted?.question, id = question?.id, revision = question?.body?.artifact?.revision;
  const actor = submitted?.route?.addressed;
  const scoped = stops.filter((event) => event.session === actor?.recipient?.agentId && event.started >= pausedAt)
    .sort((a, b) => a.started - b.started);
  const firstIndex = scoped.findIndex((event) => event.event === 'Stop');
  const first = firstIndex < 0 ? null : scoped[firstIndex];
  const next = first === null ? null : scoped[firstIndex + 1];
  const decision = first?.finished?.reply;
  let firstBoundary = 'unknown';
  if (id && first && first.retry === false && first.started >= submitted.updatedAt && decision
      && first.handle && isDeepStrictEqual(first.handle, actor.recipient.process)) {
    const immediate = nextModelRequest(requests, first, next);
    firstBoundary = decision.decision === 'block' && typeof decision.reason === 'string' && decision.reason.includes(id)
      ? (contains(immediate?.messages, decision.reason) ? 'delivered' : 'unknown') : 'missed';
  }
  const retryAllowed = !!first && !!next && next.started >= first.finished?.finished && next.event === 'Stop'
    && isDeepStrictEqual(first.handle, next.handle) && next.retry === true && next.finished?.reply?.decision === 'allow';
  const receipt = received?.id === id && Number.isSafeInteger(received?.route?.addressed?.receivedAt)
    && received.route.addressed.receivedAt >= submitted.updatedAt;
  const preserved = !!id && !!revision && actor?.sender?.agentId && actor?.recipient?.agentId
    && receipt && answered?.state === 'answered' && answered.seq > received.seq
    && answered.answer?.correlationId === id && answered.answer.body.artifactRevision === revision
    && answered.answer.from.agentId === actor.recipient.agentId && answered.answer.to.agentId === actor.sender.agentId
    && consumed?.id === id && consumed?.state === 'consumed' && consumed.seq > answered.seq
    && consumed.route.addressed.consumedBy?.agentId === actor.sender.agentId
    && replayed?.id === id && replayed?.seq === consumed.seq
    && JSON.stringify(replayed?.answer) === JSON.stringify(answered.answer)
    && JSON.stringify(replayed?.route) === JSON.stringify(consumed.route);
  return { firstBoundary, retryAllowed, receipt, preserved: !!preserved, passed: firstBoundary === 'delivered' && retryAllowed && !!preserved };
}

/**
 * Relay's own diagnostic lines from a hook's stderr, bounded. A refusal writes its reason to
 * stderr as well as stdout (exit 2), so exactly that reason text is not a diagnostic.
 * @param {string} stderr @param {any} reply @param {number|null} status @returns {string[]}
 */
export function relayDiagnostics(stderr, reply, status) {
  let rest = stderr ?? '';
  const reason = status === 2 && reply?.decision === 'block' && typeof reply.reason === 'string' ? `${reply.reason}\n` : null;
  if (reason !== null && rest.includes(reason)) rest = rest.replace(reason, '');
  return rest.split('\n').filter(Boolean).slice(0, 20).map((line) => line.slice(0, 400));
}

/** @param {string} pane */
export function claudePromptReady(pane) {
  return /^─{8,}[ \t]*\r?\n❯[^\S\r\n]*\r?\n─{8,}[ \t]*$/mu.test(pane);
}

/**
 * @param {string} pane @param {string} label
 * @param {{event:string, label:string, session:string, handle:import('../../../src/types.js').Handle|null, finished:{status:number|null}|null}[]} events
 * @param {Record<string, {process:import('../../../src/types.js').Handle|null}>} agents
 */
export function claudeSessionReady(pane, label, events, agents) {
  return claudePromptReady(pane) && events.some((event) =>
    event.label === label && event.event === 'SessionStart' && event.finished?.status === 0
    && event.handle !== null && isDeepStrictEqual(agents[event.session]?.process, event.handle));
}

/** @param {string} pane */
export function claudeManualStartupKey(pane) {
  if (!pane.includes('Make auto mode your default permission mode?')) return null;
  const [first, second] = pane.trimEnd().split('\n').slice(-2).map((line) => line.trim());
  const auto = 'Yes, set auto mode as my default permission mode';
  const manual = 'No, keep manual mode';
  if (first === `❯ ${auto}` && second === manual) return 'Down';
  if (first === auto && second === `❯ ${manual}`) return 'Enter';
  return null;
}

/** @param {StubReply[]} replies */
export function claudeFixturePermissions(replies) {
  const allow = replies.flatMap((reply) => 'tool' in reply ? [`Bash(${reply.input.command})`] : []);
  return { defaultMode: permissionMode, allow };
}

export const faultCodes = /** @type {Record<string, string>} */ ({
  'service-absent': 'UNAVAILABLE', 'service-late': 'DEADLINE', 'subscriber-overrun': 'GUARD_FAILED',
});
export const unavailable = Object.keys(faultCodes);
export const donorFaults = new Map(unavailable.map((fault) => [`donor-competing-${fault}`, fault]));
/** The donor cases run the delivery and competing-guard flows with hq's full Stop composition. */
export const donorFlows = /** @type {Record<string, string>} */ ({
  'donor-delivery': 'delivery', 'donor-interrupted': 'delivery', 'donor-competing': 'competing-guard',
  ...Object.fromEntries([...donorFaults.keys()].map((name) => [name, 'competing-guard'])),
});
export const donorCases = Object.keys(donorFlows);

/**
 * Whether a competing case judges every recipient Stop, and so must not end its sessions before
 * the retry Stop after the later delivery finishes: every donor case and every addressed fault.
 * @param {boolean} donor @param {string|undefined} fault
 */
export const waitsForLaterRetry = (donor, fault) => donor || fault !== undefined;

/**
 * True once the session's second ordinary Stop since `since` has finished and a retry Stop that
 * started after it has finished too.
 * @param {any[]} stops @param {string|null} session @param {number} since
 */
export function laterRetryFinished(stops, session, since) {
  const own = stops.filter((stop) => stop.session === session && stop.event === 'Stop');
  const later = own.filter((stop) => stop.retry === false && stop.finished && stop.started >= since)
    .sort((x, y) => x.started - y.started)[1];
  return !!later && own.some((stop) => stop.retry === true && stop.finished && stop.started >= later.finished.finished);
}

/**
 * The outer budget each wired native event gets. Stop carries the run's binding (the deployed
 * 600 s for a donor case); the other events keep the pilot's own 20 s, inside relay's SessionEnd limit.
 * @param {string} event @param {number} stopOuterMs
 */
export const hookOuterMs = (event, stopOuterMs) => event === 'Stop' ? stopOuterMs : Math.min(stopOuterMs, 20000);

/**
 * Familiar's own setup in a private session home, as an installed Familiar has it: a colour scheme
 * and an active theme, here the pinned checkout's fixture pack. Without them its observer records
 * attention, then fails its visual pass before writing the session row.
 * @param {string} home @param {string} launcher
 * @param {(program: string, args: string[], options: {cwd: string, env: Record<string, string>, timeout: number}) => Promise<{code: number|null}>} run
 */
export async function seedFamiliar(home, launcher, run) {
  const env = { PATH: '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8' };
  for (const args of [['scheme', 'set', 'dark'], ['theme', 'add', join(dirname(dirname(launcher)), 'tests/fixtures/theme-pack')]]) {
    need((await run(launcher, args, { cwd: home, env, timeout: 10000 })).code === 0, `fixture familiar ${args.slice(0, 2).join(' ')} failed`);
  }
  writeFileSync(join(home, '.config/familiar/config.yaml'), 'theme: fixture\n', { mode: 0o600 });
}
export const cases = ['delivery', 'trace-lost', 'competing-guard', ...unavailable,
  'sender-restart', 'recipient-cancel', 'recipient-idle', 'recipient-death', ...donorCases];


/** @param {any[]} requests @param {any} stop @param {any} next */
function nextModelRequest(requests, stop, next) {
  return requests.filter((request) => request.at >= stop.finished.finished && (!next || request.at < next.started))
    .sort((a, b) => a.at - b.at)[0];
}

/** @typedef {Omit<Parameters<typeof judgeAddressed>[0], 'pausedAt'|'consumed'|'replayed'|'stops'> & {pending:any, lateQuery:boolean}} DonorDelivery */


/**
 * Healthy Stops must have no diagnostics. A combined fault allows just its expected diagnostic
 * on the first normal Stop and must preserve the real claim denial and later delivery.
 * @param {{scenario:string, stops:any[], recipient:string|null, familiar:any, taskId:string|null,
 *   refreshRan:boolean, delivery?:DonorDelivery}} facts
 */
export function judgeDonor({ scenario, stops, recipient, familiar, taskId, refreshRan, delivery }) {
  const own = stops.filter((stop) => stop.session === recipient && stop.event === 'Stop')
    .sort((a, b) => a.started - b.started);
  const first = own.find((stop) => stop.retry === false);
  const fault = donorFaults.get(scenario);
  const expected = fault === undefined ? [] : [`ADDRESSED_DELIVERY_FAILED: addressed-delivery Stop ${faultCodes[fault]}`];
  const composition = own.length > 0 && own.every((stop) =>
    isDeepStrictEqual(stop.finished?.diagnostics, stop === first ? expected : []));
  const sessionId = recipient?.replace(/^claude-code:/, '') ?? '';
  const row = familiar?.sessions?.[sessionId];
  const familiarOwned = !!row && row.agentId === recipient && row.harness === 'claude-code';
  const denial = first?.finished?.reply;
  const mandatory = donorFlows[scenario] !== 'competing-guard' ? null
    : !!taskId && denial?.decision === 'block' && typeof denial.reason === 'string' && denial.reason.includes(taskId);
  const combinedFailure = fault === undefined ? null
    : mandatory === true && !!delivery && combinedFailureObserved(first, stops, delivery, fault);
  return { composition, familiarOwned, refreshRan, mandatory,
    ...(fault === undefined ? {} : { combinedFailure }),
    passed: composition && familiarOwned && refreshRan && mandatory !== false && combinedFailure !== false };
}

/** @param {any} first @param {any[]} stops @param {DonorDelivery} facts @param {string} fault */
function combinedFailureObserved(first, stops, { submitted, pending, received, answered, requests, lateQuery }, fault) {
  const id = submitted?.question?.id, route = submitted?.route?.addressed, revision = submitted?.question?.body?.artifact?.revision;
  if (!id || !revision || pending?.id !== id || pending.state !== 'pending' || pending.seq !== submitted.seq
      || pending.route?.addressed?.attemptedAt !== null || pending.route.addressed.receivedAt !== null
      || first.started < submitted.updatedAt || !isDeepStrictEqual(first.handle, route?.recipient?.process)
      || (fault === 'service-late' && !lateQuery)) return false;
  const following = stops.filter((stop) => stop.session === first.session && stop.started > first.started)
    .sort((a, b) => a.started - b.started);
  const next = following[0], reason = first.finished.reply.reason;
  if (reason.includes(id) || !contains(nextModelRequest(requests, first, next)?.messages, reason)
      || next?.event !== 'Stop' || next.retry !== true || next.finished?.reply?.decision !== 'allow'
      || !isDeepStrictEqual(next.handle, first.handle)) return false;
  const later = following.find((stop) => stop.event === 'Stop' && stop.retry === false);
  if (!later?.finished) return false;
  const proof = judgeAddressed({ pausedAt: later.started, submitted, stops, requests, received, answered, consumed: null, replayed: null });
  return proof.firstBoundary === 'delivered' && proof.retryAllowed && proof.receipt
    && received.route.addressed.receivedAt >= later.finished.finished && answered?.id === id
    && answered.state === 'answered' && answered.seq > received.seq && answered.answer?.correlationId === id
    && answered.answer.from?.agentId === route.recipient.agentId && answered.answer.to?.agentId === route.sender.agentId
    && answered.answer.body?.artifactRevision === revision;
}

/** @param {string} scenario @param {ReturnType<typeof judgeAddressed>} proof
 * @param {{failure:string|null, cleanupFailures:number, casePassed:boolean, donor?: ReturnType<typeof judgeDonor>|null}} outcome */
export function pilotVerdict(scenario, proof, { failure, cleanupFailures, casePassed, donor = null }) {
  if (Object.hasOwn(donorFlows, scenario)) {
    const flow = pilotVerdict(donorFlows[scenario], proof, { failure, cleanupFailures, casePassed });
    const passed = flow.passed && donor?.passed === true;
    return { ...proof, passed, deliveryProof: passed && scenario === 'donor-delivery', donor };
  }
  const expected = scenario === 'delivery' ? proof.passed
    : scenario === 'trace-lost' ? proof.firstBoundary === 'unknown' && proof.preserved
      : scenario === 'competing-guard' || unavailable.includes(scenario) ? proof.firstBoundary === 'missed' && casePassed
        : ['sender-restart', 'recipient-cancel', 'recipient-idle', 'recipient-death'].includes(scenario) && casePassed;
  const passed = failure === null && cleanupFailures === 0 && expected;
  return { ...proof, passed, deliveryProof: passed && scenario === 'delivery' };
}
