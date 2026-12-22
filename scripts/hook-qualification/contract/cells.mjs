// @ts-check
// Contract cells from one probe run: each check of each route the run observed becomes passed, drift,
// unknown or not-applicable, from the selection verdicts, the live payload decode and the live probe
// verdicts of that run. Pure: the run's evidence comes in as values, the contract block goes out.
import { applicableChecks, CONTRACT_CHECKS, parseContractBlock } from '../../../src/install/qualification.js';

/**
 * @typedef {{status: 'passed'|'drift'|'unknown'|'not-applicable', evidence: string[], owner?: string}} Finding
 * @typedef {{passed: boolean, checks: {name: string, status: string, detail: string}[], findings: Record<string, any>, version?: string}} Verdict
 * @typedef {Verdict|{error: string}} ProbeResult
 */

const DETAIL = 600;
const clip = (/** @type {string} */ text) => (text.length > DETAIL ? `${text.slice(0, DETAIL)}...` : text);
/** @param {Finding[]} findings @returns {Finding} the worst of several: drift, then unknown, then passed */
function combine(findings) {
  const evidence = findings.flatMap((finding) => finding.evidence);
  for (const status of /** @type {const} */ (['drift', 'unknown'])) if (findings.some((finding) => finding.status === status)) return { status, evidence };
  return { status: 'passed', evidence };
}
/** @param {string} text @returns {Finding} */
const unknown = (text) => ({ status: 'unknown', evidence: [text] });

/**
 * A live probe's named checks as one finding: unknown when the probe did not finish, its run record or
 * clean relay identity failed, or a named check is absent; else passed when every named check passed and
 * drift when any failed.
 * @param {string} label @param {string} probe @param {ProbeResult|undefined} result @param {string[]} names
 * @returns {Finding}
 */
export function fromChecks(label, probe, result, names) {
  if (result === undefined) return unknown(`${label}: the ${probe} probe did not run`);
  if ('error' in result) return unknown(`${label}: the ${probe} probe did not finish: ${clip(result.error)}`);
  const by = new Map(result.checks.map((check) => [check.name, check]));
  for (const name of ['probe-record', 'relay-clean']) {
    const check = by.get(name);
    if (check && check.status !== 'passed') return unknown(`${label}: ${probe} ${name} ${check.status}: ${clip(check.detail)}`);
  }
  const named = names.map((name) => by.get(name));
  const missing = names.filter((_, i) => named[i] === undefined);
  if (missing.length) return unknown(`${label}: ${probe} recorded no ${missing.join(', ')} check`);
  const evidence = named.map((check) => `${label}: ${probe} ${check?.name} ${check?.status}: ${clip(check?.detail ?? '')}`);
  return { status: named.every((check) => check?.status === 'passed') ? 'passed' : 'drift', evidence };
}

/** Whether the observer probe saw this kind dispatched. @param {string} label @param {ProbeResult|undefined} result @param {string} kind @returns {Finding} */
function observed(label, result, kind) {
  const base = fromChecks(label, 'delivery', result, ['observers']);
  if (base.status === 'unknown' || result === undefined || 'error' in result) return base;
  const { seen = [], missing = [] } = result.findings.observed ?? {};
  if (seen.includes(kind)) return { status: 'passed', evidence: [`${label}: delivery observers received ${kind}`] };
  if (missing.includes(kind)) return { status: 'drift', evidence: [`${label}: delivery observers never received ${kind}`] };
  return unknown(`${label}: the delivery probe does not observe ${kind}`);
}

/** @param {number} count @param {string} noun */
const counted = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * One route event under one outer probe, judged from that event's own evidence: unknown when no hanging
 * subscriber exercised it, drift when its subscribers outlived the bound or left a survivor or reap
 * incident (or the run left one no event owns), unknown when evidence is missing, else passed.
 * @param {string} label @param {string} mode @param {ProbeResult|undefined} result @param {string} event
 * @returns {Finding}
 */
function outerMode(label, mode, result, event) {
  const probe = `outer-${mode}`;
  const base = fromChecks(label, probe, result, []);
  if (base.status === 'unknown' || result === undefined || 'error' in result) return base;
  const found = result.findings.outerFailure;
  if (!found) return unknown(`${label}: ${probe} recorded no outer-failure findings`);
  const entry = found.events[event];
  if (!entry) return unknown(`${label}: ${probe} dispatched no ${event}`);
  if (!entry.exercised) return unknown(`${label}: ${probe} ${event} not exercised: no hanging subscriber${mode === 'kill' ? ' that a kill reached' : ''}`);
  const drifted = entry.longestMs > found.boundMs || entry.survivors > 0 || entry.incidents > 0 || found.unattributed.length > 0;
  const gaps = [...found.unrecorded.map((/** @type {string} */ source) => `no ${source}`), ...(entry.unmeasured ? [`${counted(entry.unmeasured, 'hanging subscriber')} without a lifetime`] : [])];
  const status = drifted ? 'drift' : gaps.length ? 'unknown' : 'passed';
  const detail = [`longest ${entry.longestMs ?? 'unmeasured'} ms (bound ${found.boundMs} ms), ${counted(entry.survivors, 'survivor')}, ${counted(entry.incidents, 'reap incident')}`,
    ...(found.unattributed.length ? [`unattributed: ${found.unattributed.join(', ')}`] : []), ...gaps].join('; ');
  return { status, evidence: [`${label}: ${probe} ${event} ${status}: ${clip(detail)}`, `${label}: ${probe} ${found.behaviour}`] };
}

/**
 * The outer timeout and outer kill behaviour of one route event: passed only when both probes exercised
 * and contained it.
 * @param {string} label @param {Record<string, ProbeResult>} probes @param {string} event @returns {Finding}
 */
function outerFailure(label, probes, event) {
  return combine(['timeout', 'kill'].map((mode) => outerMode(label, mode, probes[`outer-${mode}`], event)));
}

/**
 * Delivery of the route's reply kind: a notice's context, a guard's refusal, an observer's dispatch.
 * @param {string} label @param {Record<string, ProbeResult>} probes @param {{event: string, role: string}} route @param {string} kind
 * @returns {{finding: Finding, contextLimit: number|null}}
 */
function delivery(label, probes, { event, role }, kind) {
  const nativeEvent = event.split(':', 1)[0], result = probes.delivery;
  if (role === 'observer') return { finding: observed(label, result, kind), contextLimit: null };
  // A UserPromptSubmit guard replies through the same context channel the notice measured; the PreToolUse guard's own
  // allow carries the context measured there.
  const decided = { UserPromptSubmit: ['prompt blocked'], PreToolUse: ['tool allowed', 'tool denied'] }[nativeEvent];
  if (role === 'notice' || (role === 'guard' && decided)) {
    const context = ['SessionStart', 'UserPromptSubmit', 'PreToolUse'].includes(nativeEvent) ? fromChecks(label, 'delivery', result, [`context ${nativeEvent}`])
      : unknown(`${label}: the delivery probe measures no ${nativeEvent} context`);
    const found = result && !('error' in result) ? result.findings[`${nativeEvent}Context`] : undefined;
    const contextLimit = context.status === 'passed' && found?.outcome === 'intact' ? found.size : null;
    if (role === 'notice') return { finding: context, contextLimit };
    return { finding: combine([context, fromChecks(label, 'delivery', result, /** @type {string[]} */ (decided))]), contextLimit };
  }
  if (role === 'guard' && ['Stop', 'SubagentStop'].includes(nativeEvent)) return { finding: fromChecks(label, 'stop-retry', probes['stop-retry'], [`retry ${nativeEvent}`]), contextLimit: null };
  return { finding: unknown(`${label}: no live probe exercises a ${role} on ${event}`), contextLimit: null };
}

/**
 * The live cells of one route from the run's probe verdicts.
 * @param {{harness: string, label: string, probes: Record<string, ProbeResult>, route: {event: string, role: string}, kind: string}} options
 */
export function liveCells({ harness, label, probes, route, kind }) {
  const nativeEvent = route.event.split(':', 1)[0];
  const { finding, contextLimit } = delivery(label, probes, route, kind);
  const stopRetry = probes['stop-retry'];
  const retryNames = [`retry ${nativeEvent}`, ...(stopRetry && !('error' in stopRetry) && stopRetry.checks.some((check) => check.name === 'model requests') ? ['model requests'] : [])];
  return {
    liveDelivery: finding,
    // The harness honoured relay's encoded reply for this reply kind, as the same live session showed it.
    nativeReply: { status: finding.status, evidence: finding.evidence.map((line) => `native reply: ${line}`) },
    retryFlag: applicableChecks(harness, route).includes('retryFlag') ? fromChecks(label, 'stop-retry', stopRetry, retryNames) : null,
    outerFailure: outerFailure(label, probes, route.event),
    contextLimit,
  };
}

/**
 * The selection finding of one route from its judgeRoute report: passed with the cases it showed, unknown
 * when only an unshown case (or a version or mode mismatch) failed, drift when the harness fired an entry
 * the case does not select.
 * @param {string} label @param {{checks: string[], cases: string[]}|{error: string}|undefined} report @param {string} routeKey
 * @returns {{finding: Finding, cases: string[]}}
 */
export function selectionFinding(label, report, routeKey) {
  if (report === undefined) return { finding: unknown(`${label}: no selection run judged ${routeKey}`), cases: [] };
  if ('error' in report) return { finding: unknown(`${label}: selection for ${routeKey} did not finish: ${clip(report.error)}`), cases: [] };
  const failures = report.checks.filter((line) => line.endsWith(' FAIL'));
  const evidence = [`${label}: selection.mjs judgeRoute ${routeKey}: ${clip(report.checks.join(' | '))}`];
  const inconclusive = (/** @type {string} */ line) => / not shown FAIL$/.test(line) || /^harness version |^session mode /.test(line);
  const status = !failures.length ? 'passed' : failures.every(inconclusive) ? 'unknown' : 'drift';
  return { finding: { status, evidence }, cases: report.cases };
}

/**
 * The decode finding of one route from decode.mjs's compareLive result: passed when every shown case decodes
 * with no field or entry shape the timed input lacks, drift on any such problem or a decode failure in a case
 * the benchmark timed, unknown when only a case went unshown or a shown case was never timed (its payload has
 * no timed input to compare with, so a difference there is a coverage gap, not a change in the harness).
 * Cases the mode cannot show are skipped.
 * @param {string} label @param {{cases: {case: string, ok: boolean, problems: string[], timed: boolean}[], versionOk: boolean, modeOk: boolean}|{error: string}|undefined} live
 * @param {string} routeKey @param {string[]} notApplicable
 * @returns {Finding}
 */
export function decodeFinding(label, live, routeKey, notApplicable) {
  if (live === undefined) return unknown(`${label}: no timed input for ${routeKey} was compared (the manifest set names none)`);
  if ('error' in live) return unknown(`${label}: decode for ${routeKey} did not finish: ${clip(live.error)}`);
  if (!live.versionOk || !live.modeOk) return unknown(`${label}: the decoded run was not recorded at this version and mode`);
  const shown = live.cases.filter((item) => !notApplicable.includes(item.case));
  const untimed = shown.filter((item) => !item.timed && !item.problems.every((problem) => problem.endsWith('case not shown')));
  const cases = shown.filter((item) => !untimed.includes(item));
  const problems = [...cases.flatMap((item) => item.problems.map((problem) => `${item.case}: ${problem}`)),
    ...untimed.map((item) => `${item.case}: not timed by the benchmark, so its payload has no timed input to compare with`)];
  const evidence = [`${label}: decode.mjs --live ${routeKey}: ${clip(problems.length ? problems.join('; ') : `cases ${cases.map((item) => item.case).join(', ')} decoded with no field or entry shape the timed input lacks`)}`];
  if (!problems.length) return { status: 'passed', evidence };
  const drifted = cases.some((item) => item.problems.some((problem) => !problem.endsWith('case not shown')));
  return { status: drifted ? 'drift' : 'unknown', evidence };
}

/**
 * One contract block: every route the run observed, each required check a cell, each check its role and
 * event exempt not-applicable. A route the mode cannot show at all has every cell not-applicable.
 * @param {{harness: string, version: string, mode: string, platform: string, relayCommit: string, at: string, note: string,
 *   routes: {event: string, role: string, kind: string}[], label: string, probes: Record<string, ProbeResult>,
 *   selection: (routeKey: string) => {finding: Finding, cases: string[]}, decode: (routeKey: string) => Finding,
 *   notApplicable: (routeKey: string) => string|null}} options
 * @returns {import("../../../src/types.js").ContractBlock}
 */
export function contractBlock({ harness, version, mode, platform, relayCommit, at, note, routes, label, probes, selection, decode, notApplicable }) {
  const cell = (/** @type {Finding} */ finding) => ({ status: finding.status, at, evidence: finding.evidence, ...(finding.owner ? { owner: finding.owner } : {}) });
  const block = { version, sessionMode: mode, platform, relayCommit, note, routes: routes.map(({ event, role, kind }) => {
    const required = applicableChecks(harness, { event, role });
    const exempt = { status: /** @type {const} */ ('not-applicable'), at, evidence: [] };
    const absent = notApplicable(event);
    if (absent !== null) {
      return { event, role, cases: [], contextLimit: null,
        ...Object.fromEntries(CONTRACT_CHECKS.map((check) => [check, required.includes(check) ? { status: 'not-applicable', at, evidence: [absent] } : exempt])) };
    }
    const chosen = selection(event), live = liveCells({ harness, label, probes, route: { event, role }, kind });
    /** @type {Record<string, Finding|null>} */
    const findings = { selection: chosen.finding, decode: decode(event), nativeReply: live.nativeReply, liveDelivery: live.liveDelivery, retryFlag: live.retryFlag, outerFailure: live.outerFailure };
    return { event, role, cases: chosen.cases, contextLimit: live.contextLimit,
      ...Object.fromEntries(CONTRACT_CHECKS.map((check) => {
        const finding = findings[check];
        return [check, required.includes(check) && finding ? cell(finding) : exempt];
      })) };
  }) };
  return parseContractBlock(harness, block, 'the probe run\'s contract block');
}
