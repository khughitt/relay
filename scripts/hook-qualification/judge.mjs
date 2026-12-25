// @ts-check
// Judges one route's transport latency evidence against the frozen qualification table (plan
// revision 3, "Final route qualification", amended by relay-507d03 for busy-host passes).
//
//   node judge.mjs RESULT.json...     judge one route's per-host, per-runtime results; exit 0 on pass
//
// A route passes only on complete results: one host per platform (design revision 8; a second host
// is measured only for a different platform), each host given with a Node 22 and a
// development-runtime run and judged on its own, all of one clean candidate commit and the same fixture work for each
// mapped invocation on both sides (reply encodings differ by protocol), each against
// that host's own frozen deployed composition (or its native-only path), with every condition's
// exact sample count, no failed or excluded call, no survivor, and every bound met. Moderately busy
// runs within qualification.contention's load ceiling and capped baseline spread qualify as passed;
// contested misses or excess load report verdict "inconclusive" (rerun on an idle host) rather than
// route failure. Synthetic results are transport evidence; a policy route's own cost is replayed
// separately before cutover.
import { readFileSync } from 'node:fs';
import { isEntry } from './entry.mjs';
import { statistics } from './statistics.mjs';
import { validateManifest, checkRetainedWork, eventRelayed, presentsInDispatch } from './baseline.mjs';
import { ADDRESSED_WORK_SHA256, FIXTURE_WORK_SHA256 } from './fixture-programs.mjs';
import { requireContention, spreadsWithinIdleFloor, summarizeLoad } from './contention.mjs';

/** @param {string} runtime */
const major = (runtime) => Number(/^v(\d+)\./.exec(runtime)?.[1] ?? NaN);
/** @param {number} n */
const ms = (n) => n.toFixed(1);

/** @type {readonly [string, readonly ['p95'|'p99'|'max', string][]][]} */
const CAPPED_BOUNDS = Object.freeze([
  ['warm', [['p95', 'p95DeltaMs'], ['p99', 'p99DeltaMs'], ['max', 'maxDeltaMs']]],
  ['cold', [['p99', 'p99DeltaMs'], ['max', 'maxDeltaMs']]],
  ['concurrent', [['p99', 'p99DeltaMs'], ['max', 'maxDeltaMs']]],
]);

/**
 * Core evaluation returning hardFailures separately from inconclusiveReasons for single-runtime callers.
 * @param {any[]} samples
 * @param {any} workload
 */
function judgeCore(samples, workload) {
  const contention = requireContention(workload);
  const q = workload.qualification, c = q.conditions;
  /** @type {string[]} */
  const hardFailures = [];
  /** @type {string[]} */
  const inconclusiveReasons = [];
  /** @type {any[]} */
  const rows = [];
  /** @type {string[]} */
  const evidence = [];
  let complete = true;
  const incomplete = (/** @type {string} */ message) => { complete = false; hardFailures.push(message); };
  if (!Array.isArray(samples) || samples.length === 0) {
    return {
      verdict: /** @type {'failed'} */ ('failed'),
      passed: false,
      inconclusive: false,
      complete: false,
      hardFailures: ['no results'],
      failures: ['no results'],
      inconclusiveReasons,
      rows,
      evidence,
    };
  }
  const route = samples[0].route, label = `${route?.harness} ${route?.event}${route?.case === undefined ? '' : ` ${route.case}`}`;
  if (samples.some((r) => r.route?.harness !== route.harness || r.route?.event !== route.event || r.route?.case !== route.case || r.route?.outerMs !== route.outerMs)) incomplete('results are for more than one route');
  if (samples.some((r) => r.mode !== 'measure')) incomplete('pilot results exercise one case per condition and never qualify');
  // One clean candidate, one config, one set of fixtures, everywhere.
  const commits = new Set(samples.map((r) => r.candidate?.commit));
  if (commits.size !== 1 || ![...commits].every((x) => typeof x === 'string' && /^[0-9a-f]{40}$/.test(x))) hardFailures.push('results do not name one candidate commit');
  if (samples.some((r) => r.candidate?.dirty !== false)) hardFailures.push('a candidate had uncommitted changes');
  if (new Set(samples.map((r) => r.candidate?.configSha256)).size !== 1) hardFailures.push('results do not name one candidate config');
  // Every host measures its own rendering of that one frozen template.
  for (const r of samples) if (!/^[0-9a-f]{64}$/.test(r.candidate?.measuredConfigSha256)) hardFailures.push(`${r.host} ${r.runtime}: the result names no measured candidate config`);
  const commit = [...commits][0];
  // Every host given, each with the Node floor and a development runtime; one host is enough.
  for (const host of new Set(samples.map((r) => r.host))) {
    const majors = samples.filter((r) => r.host === host).map((r) => major(r.runtime));
    if (!majors.includes(q.runtimes.floorMajor) || !majors.some((m) => Number.isFinite(m) && m !== q.runtimes.floorMajor)) incomplete(`${host} needs a Node 22 and a development runtime run`);
  }
  // A declared candidate-only invocation is one fact about the route: every result names the same
  // declaration and the same selected program.
  const additions = new Set(samples.map((r) => JSON.stringify([r.manifest?.candidateOnly ?? null, r.addition?.invocation ?? null, r.addition?.sha256 ?? null, r.addition?.work ?? null])));
  if (additions.size !== 1) hardFailures.push('the candidate-only addition metadata differs across results');
  const notices = new Set(samples.map((r) => JSON.stringify([r.manifest?.candidateNotices ?? null, r.notices ?? null])));
  if (notices.size !== 1) hardFailures.push('the candidate notice metadata differs across results');
  const observers = new Set(samples.map((r) => JSON.stringify([r.manifest?.candidateObservers ?? null, r.observers ?? null])));
  if (observers.size !== 1) hardFailures.push('the candidate observer metadata differs across results');
  const addedBranches = new Set(samples.map((r) => JSON.stringify([r.manifest?.candidateBranches ?? null, r.candidateBranches ?? null])));
  if (addedBranches.size !== 1) hardFailures.push('the candidate native branch metadata differs across results');
  const schedule = q.schedules[route.harness];
  if (!schedule) hardFailures.push(`${route.harness} has no verified scheduling evidence; its routes stay unmeasured`);
  for (const r of samples) {
    const where = `${r.host} ${r.runtime}`;
    let manifest;
    try { manifest = validateManifest(r.manifest, { harness: route.harness, event: route.event }); }
    catch (error) { hardFailures.push(`${where}: ${/** @type {Error} */ (error).message}`); continue; }
    if (manifest.case !== route.case) hardFailures.push(`${where}: the result is for case ${route.case ?? 'none'} but its manifest times ${manifest.case ?? 'none'}`);
    if (manifest.host !== r.host) hardFailures.push(`${where}: the baseline manifest is for ${manifest.host}; each host freezes its own deployment`);
    const ancestor = r.harnessAncestor;
    if (!Number.isInteger(ancestor?.pid) || ancestor.resolved !== ancestor.pid) hardFailures.push(`${where}: the harness ancestor check is ${ancestor ? `failed (hooks resolved session ${ancestor.resolved ?? 'none'}, not the route process ${ancestor.pid})` : 'missing'}`);
    let relayed = null;
    try { relayed = Array.isArray(manifest.inventory?.relayedEvents) ? eventRelayed(manifest.inventory, route.event, manifest.case) : null; }
    catch (error) { hardFailures.push(`${where}: ${/** @type {Error} */ (error).message}`); continue; }
    if (relayed === null) hardFailures.push(`${where}: the manifest records no deployment inventory`);
    else if (relayed !== (manifest.baselineKind === 'deployed-relay-plus-native')) {
      hardFailures.push(`${where}: the deployment ${relayed ? 'relays' : 'does not relay'} ${route.event}${manifest.case ? ` case ${manifest.case}` : ''} but the baseline is ${manifest.baselineKind}`);
    }
    if (manifest.baselineKind === 'deployed-relay-plus-native' && r.deployedDigest !== manifest.deployed.packageSha256) hardFailures.push(`${where}: the deployed package run is not the frozen deployed artifact`);
    if (schedule && manifest.schedule.kind !== schedule.kind) hardFailures.push(`${where}: the baseline is scheduled ${manifest.schedule.kind}; ${route.harness} runs matching hooks ${schedule.kind}`);
    try { checkRetainedWork(manifest, r.workLists ?? { baseline: [], candidate: [] }); } catch (error) { hardFailures.push(`${where}: ${/** @type {Error} */ (error).message}`); }
    for (const entry of manifest.replacementMap) {
      const base = r.fixtures?.baseline?.[entry.baseline], cand = r.fixtures?.candidate?.[entry.candidate];
      if (!base || base !== cand) hardFailures.push(`${where}: ${entry.invocation} runs different fixture work on the two sides`);
    }
    if (presentsInDispatch(manifest)) judgePresentation(r, where, manifest.candidateOnly, c.concurrent.batchSize, hardFailures);
    else if (manifest.candidateOnly !== undefined) judgeAddition(r, where, manifest.candidateOnly, hardFailures);
    for (const notice of manifest.candidateNotices ?? []) judgeDeclaredSubscriber(r, where, notice, 'notice', hardFailures);
    for (const observer of manifest.candidateObservers ?? []) judgeDeclaredSubscriber(r, where, observer, 'observer', hardFailures);
    for (const branch of manifest.candidateBranches ?? []) judgeCandidateBranch(r, where, branch, hardFailures);
    const { isIdle, loadSummary } = judgeConditions(r, where, manifest, c, contention, hardFailures, inconclusiveReasons, incomplete, rows);
    const warm = r.conditions?.warm;
    if (warm?.baseline?.length && warm?.candidate?.length) {
      const b = statistics(warm.baseline.map((/** @type {any} */ s) => s.elapsedMs)), x = statistics(warm.candidate.map((/** @type {any} */ s) => s.elapsedMs));
      const loadToken = loadSummary.load1Max === null || loadSummary.loadPerCoreMax === null
        ? 'load=unknown'
        : `load=${isIdle ? 'idle' : 'busy'}(maxLoad1=${loadSummary.load1Max.toFixed(2)},maxPerCore=${loadSummary.loadPerCoreMax.toFixed(2)})`;
      evidence.push(`host=${r.host} outerMs=${route.outerMs} runtime=${r.runtime} ${label} commit=${commit} baseline=${manifest.baselineKind} template=${r.candidate.configSha256} measured=${r.candidate.measuredConfigSha256} warm p95 delta ${ms(x.p95 - b.p95)} p99 delta ${ms(x.p99 - b.p99)} max delta ${ms(x.max - b.max)} ms ${loadToken}`);
    }
  }
  const failures = [...hardFailures, ...inconclusiveReasons];
  /** @type {'passed'|'inconclusive'|'failed'} */
  const verdict = (!complete || hardFailures.length > 0)
    ? 'failed'
    : inconclusiveReasons.length > 0
      ? 'inconclusive'
      : 'passed';
  return { verdict, passed: verdict === 'passed', inconclusive: verdict === 'inconclusive', complete, hardFailures, failures, inconclusiveReasons, rows, evidence };
}

/**
 * @param {any[]} samples one route's results, one per host and runtime
 * @param {any} workload
 * @returns {{verdict: 'passed'|'inconclusive'|'failed', passed: boolean, inconclusive: boolean, complete: boolean, failures: string[], inconclusiveReasons: string[], rows: any[], evidence: string[]}}
 */
export function judge(samples, workload) {
  const { hardFailures: _hard, ...publicVerdict } = judgeCore(samples, workload);
  return publicVerdict;
}

/**
 * Classifies one runtime's route result on its own (ignoring the expected missing-second-runtime
 * completeness failure) so run.mjs can re-measure inconclusive results while preserving passed
 * routes and genuine idle misses.
 * @param {any} result
 * @param {any} workload
 * @returns {'passed'|'inconclusive'|'failed'}
 */
export function classifySingleRuntime(result, workload) {
  const { hardFailures, inconclusiveReasons } = judgeCore([result], workload);
  const otherHard = hardFailures.filter((f) => !/Node 22 and a development runtime/.test(f));
  if (otherHard.length > 0) return 'failed';
  if (inconclusiveReasons.length > 0) return 'inconclusive';
  return 'passed';
}

/**
 * @param {any} r @param {string} where @param {any} manifest @param {any} c
 * @param {import('./contention.mjs').ContentionConfig} contention
 * @param {string[]} hardFailures @param {string[]} inconclusiveReasons
 * @param {(m: string) => void} incomplete @param {any[]} rows
 */
function judgeConditions(r, where, manifest, c, contention, hardFailures, inconclusiveReasons, incomplete, rows) {
  const k = r.conditions ?? {};
  const loadSummary = summarizeLoad(r.load, r.cpus, contention);
  /** @type {Record<string, ReturnType<typeof statistics>>} */
  const baselineStats = {};
  /** @type {Record<string, ReturnType<typeof statistics>>} */
  const candidateStats = {};
  /** @type {string[]} */
  const rawLatencyMisses = [];

  const row = (/** @type {string} */ name, /** @type {number[]} */ values) => { const s = statistics(values); rows.push({ host: r.host, runtime: r.runtime, case: name, ...s }); return s; };
  const exact = (/** @type {string} */ name, /** @type {any[]|undefined} */ list, /** @type {number} */ n) => {
    if (!Array.isArray(list) || list.length !== n) { incomplete(`${where}: ${name} needs ${n} samples, has ${Array.isArray(list) ? list.length : 0}`); return false; }
    return true;
  };
  const sound = (/** @type {string} */ name, /** @type {any[]} */ list, /** @type {boolean} */ candidate) => {
    if (list.some((s) => !s.ok)) hardFailures.push(`${where}: ${name} has failed calls; none may be excluded`);
    if (list.some((s) => s.survivors?.length)) hardFailures.push(`${where}: ${name} left surviving processes`);
    if (candidate && list.some((s) => failureDiagnostic(name.split(' ', 1)[0], s))) hardFailures.push(`${where}: a ${name} dispatch printed a failure diagnostic`);
  };
  /** The gated comparison of one condition: each side's samples, their deltas and the absolute bound. */
  const compare = (/** @type {string} */ name, /** @type {any} */ pair, /** @type {number} */ n, /** @type {any} */ bounds) => {
    if (!exact(`${name} baseline`, pair?.baseline, n) || !exact(`${name} candidate`, pair?.candidate, n)) return;
    sound(`${name} baseline`, pair.baseline, false); sound(`${name} candidate`, pair.candidate, true);
    if (manifest.schedule.kind === 'parallel' && manifest.branches.length > 1 && pair.baseline.some((/** @type {any} */ s) => !overlapped(s.branches))) {
      hardFailures.push(`${where}: ${name} baseline branches did not overlap; a parallel event was serialized`);
    }
    if (manifest.schedule.kind === 'serial' && manifest.branches.length > 1 && !pair.baseline.every((/** @type {any} */ s) => inOrder(s.branches))) {
      hardFailures.push(`${where}: ${name} baseline branches overlapped; a serial event ran in parallel`);
    }
    const b = row(`${name} baseline`, pair.baseline.map((/** @type {any} */ s) => s.elapsedMs));
    const x = row(`${name} candidate`, pair.candidate.map((/** @type {any} */ s) => s.elapsedMs));
    baselineStats[name] = b;
    candidateStats[name] = x;
    for (const [q, bound] of /** @type {[('p95'|'p99'|'max'), string][]} */ ([['p95', 'p95DeltaMs'], ['p99', 'p99DeltaMs'], ['max', 'maxDeltaMs']])) {
      if (bounds[bound] !== undefined && x[q] - b[q] > bounds[bound]) rawLatencyMisses.push(`${name} ${q} delta ${ms(x[q] - b[q])} > ${bounds[bound]} ms`);
    }
    if (x.max > bounds.absoluteMaxMs) rawLatencyMisses.push(`${name} absolute max ${ms(x.max)} > ${bounds.absoluteMaxMs} ms`);
  };
  compare('warm', k.warm, c.warm.samples, c.warm.bounds);
  compare('cold', k.cold, c.cold.samples, c.cold.bounds);
  compare('concurrent', k.concurrent, c.concurrent.batches * c.concurrent.batchSize, c.concurrent.bounds);
  // Warm samples reuse one runtime directory per side; every cold sample has its own, never a warm one.
  for (const side of ['baseline', 'candidate']) {
    const warmDirs = new Set((k.warm?.[side] ?? []).map((/** @type {any} */ s) => s.stateDir)), coldDirs = (k.cold?.[side] ?? []).map((/** @type {any} */ s) => s.stateDir);
    if (warmDirs.size > 1) hardFailures.push(`${where}: warm ${side} samples ran in more than one runtime directory (fresh state is a cold sample)`);
    if (new Set(coldDirs).size !== coldDirs.length || coldDirs.some((/** @type {string} */ d) => warmDirs.has(d))) hardFailures.push(`${where}: cold ${side} samples share a runtime directory with each other or with warm samples`);
  }
  if (k.concurrent && k.concurrent.lostOccurrences !== 0) hardFailures.push(`${where}: concurrent calls lost ${k.concurrent.lostOccurrences} occurrence(s)`);
  if (exact('missing first command', k.missing, c.missing.samples)) {
    const s = row('missing first command', k.missing.map((/** @type {any} */ x) => x.elapsedMs));
    if (k.missing.some((/** @type {any} */ x) => !x.ok || x.observed !== x.expected)) hardFailures.push(`${where}: a missing first command did not fail as its role requires`);
    if (k.missing.some((/** @type {any} */ x) => x.fallback)) hardFailures.push(`${where}: a missing first command fell back to another executable`);
    if (k.missing.some((/** @type {any} */ x) => x.survivors?.length)) hardFailures.push(`${where}: missing first command left surviving processes`);
    if (s.max > c.missing.bounds.maxMs) rawLatencyMisses.push(`missing first command max ${ms(s.max)} > ${c.missing.bounds.maxMs} ms`);
  }
  if (exact('timeout with grandchild', k.timeout, c.timeout.samples)) {
    const s = row('timeout with grandchild', k.timeout.map((/** @type {any} */ x) => x.elapsedMs));
    if (k.timeout.some((/** @type {any} */ x) => x.survivors?.length)) hardFailures.push(`${where}: timeout with grandchild left surviving processes`);
    if (k.timeout.some((/** @type {any} */ x) => !x.ok || x.cleanup !== 'complete')) hardFailures.push(`${where}: timeout with grandchild cleanup did not complete`);
    const limit = r.timeoutMs ?? 1000;
    if (s.max > limit + c.timeout.bounds.overTimeoutMs) rawLatencyMisses.push(`timeout with grandchild took ${ms(s.max)} > ${limit} + ${c.timeout.bounds.overTimeoutMs} ms`);
  }
  if (exact('supervisor-alone', k.supervisorAlone, c.supervisorAlone.samples)) {
    row('supervisor-alone startup', k.supervisorAlone.map((/** @type {any} */ x) => x.startupMs));
    row('supervisor-alone cleanup', k.supervisorAlone.map((/** @type {any} */ x) => x.cleanupMs));
    const s = row('supervisor-alone combined', k.supervisorAlone.map((/** @type {any} */ x) => x.combinedMs));
    if (s.p99 > c.supervisorAlone.bounds.combinedP99Ms || s.max > c.supervisorAlone.bounds.combinedMaxMs) {
      rawLatencyMisses.push(`supervisor-alone combined p99 ${ms(s.p99)} / max ${ms(s.max)} exceeds ${c.supervisorAlone.bounds.combinedP99Ms} / ${c.supervisorAlone.bounds.combinedMaxMs} ms`);
    }
    if (k.supervisorAlone.some((/** @type {any} */ x) => x.cleanup !== 'complete')) hardFailures.push(`${where}: supervisor-alone cleanup incomplete`);
  }
  // Diagnostic rows: required, never gated by a number of their own.
  const none = k.noSubscriber, n = c.noSubscriber.samples, relayed = manifest.baselineKind === 'deployed-relay-plus-native';
  if (!none || none.candidate?.length !== n || none.native?.length !== n || (relayed && none.deployed?.length !== n)) incomplete(`${where}: no-subscriber diagnostics need ${n} samples each for the candidate, native${relayed ? ' and deployed' : ''} paths`);
  else {
    if (relayed) row('no-subscriber deployed', none.deployed);
    row('no-subscriber candidate', none.candidate); row('no-subscriber native', none.native);
    if (!Array.isArray(none.failures) || none.failures.length) incomplete(`${where}: a no-subscriber diagnostic failed`);
    if (none.starts?.candidate !== false) hardFailures.push(`${where}: the empty candidate started a supervisor`);
    if (none.speculative) {
      row('no-subscriber speculative', none.speculative);
      if (none.starts?.speculative !== true) incomplete(`${where}: the speculative supervisor start was not observed`);
    }
  }

  const isIdle = loadSummary.load1Max !== null
    && loadSummary.idleLoad1Limit !== null
    && loadSummary.load1Max <= loadSummary.idleLoad1Limit
    && spreadsWithinIdleFloor(baselineStats, contention);
  const load1Label = loadSummary.load1Max === null ? 'unknown' : loadSummary.load1Max.toFixed(2);
  const lpcLabel = loadSummary.loadPerCoreMax === null ? 'unknown' : loadSummary.loadPerCoreMax.toFixed(2);

  if (rawLatencyMisses.length > 0) {
    if (isIdle) {
      for (const detail of rawLatencyMisses) hardFailures.push(`${where}: ${detail}`);
    } else {
      for (const detail of rawLatencyMisses) {
        inconclusiveReasons.push(`${where}: contested/inconclusive (rerun on an idle host): ${detail} at load1=${load1Label} (loadPerCore=${lpcLabel})`);
      }
    }
  } else if (!isIdle) {
    if (loadSummary.load1Max === null || loadSummary.exceededMaxLoad) {
      const limitLabel = loadSummary.maxLoad1Limit === null ? 'limit' : loadSummary.maxLoad1Limit.toFixed(2);
      inconclusiveReasons.push(`${where}: contested/inconclusive (rerun on an idle host): max load1 ${loadSummary.load1Max === null ? 'unavailable' : loadSummary.load1Max.toFixed(2)} (loadPerCore=${loadSummary.loadPerCoreMax === null ? 'unavailable' : loadSummary.loadPerCoreMax.toFixed(2)}) exceeds ${limitLabel}`);
    }
    for (const [cond, entries] of CAPPED_BOUNDS) {
      const b = baselineStats[cond], x = candidateStats[cond];
      if (!b || !x) continue;
      const floorRow = /** @type {Record<string, number>} */ (
        /** @type {Record<string, unknown>} */ (contention.idleBaselineSpreadMs)[cond]
      );
      for (const [q, boundKey] of entries) {
        const boundMs = c[cond].bounds[boundKey];
        if (boundMs === undefined) continue;
        const effectiveBaseline = Math.min(b[q], b.p50 + floorRow[q]);
        if (x[q] - effectiveBaseline > boundMs) {
          inconclusiveReasons.push(`${where}: contested/inconclusive (rerun on an idle host): ${cond} ${q} capped delta ${ms(x[q] - effectiveBaseline)} > ${boundMs} ms (baseline spread ${ms(b[q] - b.p50)} ms above p50)`);
        }
      }
    }
  }

  return { isIdle, loadSummary };
}

/**
 * The candidate-only invocation's own evidence: the addressed stand-in's work, selected and run once
 * in every timed candidate sample and never in a baseline sample, so its cost is inside the candidate
 * durations the unchanged gates judge.
 * @param {any} r @param {string} where @param {string} addition @param {string[]} failures
 */
function judgeAddition(r, where, addition, failures) {
  const a = r.addition;
  if (!a || a.invocation !== addition || !/^[0-9a-f]{64}$/.test(a.sha256 ?? '')) { failures.push(`${where}: the candidate-only ${addition} has no selected program evidence`); return; }
  if (a.work !== ADDRESSED_WORK_SHA256 || r.fixtures?.candidate?.[addition] !== ADDRESSED_WORK_SHA256) failures.push(`${where}: the candidate-only ${addition} ran work that is not the addressed stand-in's`);
  for (const name of ['warm', 'cold', 'concurrent']) {
    for (const [side, runs] of /** @type {[string, number][]} */ ([['candidate', 1], ['baseline', 0]])) {
      const off = (r.conditions?.[name]?.[side] ?? []).filter((/** @type {any} */ s) => s.addressedInvocations !== runs);
      if (off.length) failures.push(`${where}: ${off.length} ${name} ${side} sample(s) did not run the addressed guard ${runs === 1 ? 'exactly once' : 'zero times'} (observed ${[...new Set(off.map((/** @type {any} */ s) => s.addressedInvocations ?? 'none'))].join(', ')})`);
    }
  }
}

/** The whole stderr of a call that found its session's notice already taken by a parallel call. */
const NOTHING_LEFT = /^(ADDRESSED_DELIVERY_SKIPPED: \S+ empty|ADDRESSED_DELIVERY_FAILED: \S+ \S+ NOT_RESERVED)\n$/;

/**
 * A candidate sample's failure diagnostic, or null: anything it printed, except by a concurrent call on a route that
 * presents notices, which says so when another call of its batch took the one notice they share.
 * @param {string} condition @param {{stderr?: string, presented?: number}} sample @returns {string|null}
 */
export function failureDiagnostic(condition, { stderr, presented }) {
  if (!stderr || (condition === 'concurrent' && presented === 0 && NOTHING_LEFT.test(stderr))) return null;
  return stderr;
}

/**
 * The evidence of an addition dispatch presents itself: the reply of every warm and cold candidate call carried the one
 * notice submitted for it, and exactly one call of each concurrent batch carried the batch's while the others said none
 * was left, so the presentation's cost is inside the candidate durations the unchanged gates judge.
 * @param {any} r @param {string} where @param {string} addition @param {number} batchSize @param {string[]} failures
 */
function judgePresentation(r, where, addition, batchSize, failures) {
  if (r.addition?.invocation !== addition || r.addition.inDispatch !== true) failures.push(`${where}: the candidate-only ${addition} has no evidence that dispatch presented it`);
  if (r.fixtures?.candidate?.[addition] !== undefined) failures.push(`${where}: the candidate-only ${addition} is credited with fixture work, but dispatch runs no program for it`);
  for (const name of ['warm', 'cold']) {
    const off = (r.conditions?.[name]?.candidate ?? []).filter((/** @type {any} */ s) => s.presented !== 1);
    if (off.length) failures.push(`${where}: ${off.length} ${name} candidate sample(s) did not present their notice`);
  }
  const calls = r.conditions?.concurrent?.candidate ?? [];
  const silent = calls.filter((/** @type {any} */ s) => s.presented === 0 && !NOTHING_LEFT.test(s.stderr ?? '')).length;
  if (silent) failures.push(`${where}: ${silent} concurrent candidate call(s) neither presented the notice nor said none was left`);
  let off = 0;
  for (let i = 0; i < calls.length; i += batchSize) if (calls.slice(i, i + batchSize).reduce((/** @type {number} */ n, /** @type {any} */ s) => n + (s.presented ?? NaN), 0) !== 1) off++;
  if (off) failures.push(`${where}: ${off} concurrent batch(es) did not present their one notice exactly once`);
}

/**
 * A declared candidate notice's or observer's own evidence: its selected program ran the standard fixture
 * work. Its one run per timed candidate sample is in that sample's invocation count, and its cost inside the
 * candidate durations the unchanged gates judge.
 * @param {any} r @param {string} where @param {string} invocation @param {'notice'|'observer'} role @param {string[]} failures
 */
function judgeDeclaredSubscriber(r, where, invocation, role, failures) {
  const selected = r[`${role}s`];
  const evidence = Array.isArray(selected) ? selected.find((/** @type {any} */ x) => x?.invocation === invocation) : undefined;
  if (!evidence || !/^[0-9a-f]{64}$/.test(evidence.sha256 ?? '')) { failures.push(`${where}: the candidate ${role} ${invocation} has no selected program evidence`); return; }
  if (evidence.work !== FIXTURE_WORK_SHA256 || r.fixtures?.candidate?.[invocation] !== FIXTURE_WORK_SHA256) failures.push(`${where}: the candidate ${role} ${invocation} ran work that is not the standard fixture work`);
}

/** @param {any} r @param {string} where @param {{name: string, fixture: string}} branch @param {string[]} failures */
function judgeCandidateBranch(r, where, branch, failures) {
  const b = Array.isArray(r.candidateBranches) ? r.candidateBranches.find((/** @type {any} */ x) => x?.name === branch.name) : undefined;
  if (!b || b.fixture !== branch.fixture || b.work !== FIXTURE_WORK_SHA256 || r.fixtures?.candidate?.[branch.name] !== FIXTURE_WORK_SHA256) {
    failures.push(`${where}: the candidate native branch ${branch.name} ran work that is not the standard fixture work`);
  }
}

/** Every branch had started before the first one finished. @param {{startedMs: number, elapsedMs: number}[]|undefined} branches */
function overlapped(branches) {
  if (!Array.isArray(branches) || branches.length < 2) return false;
  return Math.max(...branches.map((b) => b.startedMs)) < Math.min(...branches.map((b) => b.startedMs + b.elapsedMs));
}

/** Each branch started only once the one before it had finished. @param {{startedMs: number, elapsedMs: number}[]|undefined} branches */
function inOrder(branches) {
  if (!Array.isArray(branches) || branches.length < 2) return false;
  const byStart = [...branches].sort((a, b) => a.startedMs - b.startedMs);
  return byStart.slice(1).every((b, i) => b.startedMs >= byStart[i].startedMs + byStart[i].elapsedMs);
}

if (isEntry(import.meta.url)) {
  const files = process.argv.slice(2);
  if (!files.length) { process.stderr.write('usage: node judge.mjs RESULT.json...\n'); process.exit(2); }
  const workload = JSON.parse(readFileSync(new URL('./workload.json', import.meta.url), 'utf8'));
  const verdict = judge(files.map((file) => JSON.parse(readFileSync(file, 'utf8'))), workload);
  process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  process.exitCode = verdict.passed ? 0 : 1;
}
