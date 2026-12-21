// @ts-check
// Evidence extraction for live probe runs: loadRun reads a run directory written by cli.mjs, and
// judgeRun turns it into named checks from the expectations recorded in probe.json. judgeRun is pure,
// so the verdict rules are tested without a harness.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { requestText } from './gemini-stub.mjs';

// Claude Code notification events carry their matcher (Notification:idle_prompt).
const RECORD = /^(\d+)-(\d+)-([a-z]+)-(.+)-([A-Za-z]+(?::[a-z_]+)?)\.json$/;
const json = (/** @type {string} */ path, /** @type {any} */ fallback) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; } };
const list = (/** @type {string} */ dir) => existsSync(dir) ? readdirSync(dir).sort() : [];

/** Records named <ms>-<pid>-<mode>-<kind>-<event>.json, oldest first. @param {string} dir */
export function records(dir) {
  return list(dir).flatMap((file) => {
    const match = RECORD.exec(file);
    if (!match) return [];
    const text = readFileSync(join(dir, file), 'utf8');
    let body = null;
    try { body = JSON.parse(text); } catch {}
    return [{ file, at: Number(match[1]), pid: Number(match[2]), mode: match[3], kind: match[4], event: match[5], text, body }];
  }).sort((a, b) => a.at - b.at || a.file.localeCompare(b.file));
}

// The Gemini stand-in logs `model-<n>.json` as { route, model, main, body }.
const GEMINI = /^model-(\d+)\.json$/;
const geminiNumber = (/** @type {string} */ file) => Number(/** @type {RegExpExecArray} */ (GEMINI.exec(file))[1]);

/**
 * Model requests that carry tools, in order; internal requests (titles, token counts) carry none. A Gemini
 * stand-in log counts only its main requests, in request order, as the text that reached the model.
 * @param {string} dir @returns {{file: string, text: string}[]}
 */
export function modelRequests(dir) {
  const files = list(dir);
  const logged = files.filter((file) => !GEMINI.test(file) && file.endsWith('.json') && !file.includes('count_tokens')).flatMap((file) => {
    const body = json(join(dir, file), null);
    return body && Array.isArray(body.tools) && body.tools.length > 0 ? [{ file, text: JSON.stringify(body) }] : [];
  });
  const gemini = files.filter((file) => GEMINI.test(file)).sort((a, b) => geminiNumber(a) - geminiNumber(b)).flatMap((file) => {
    const record = json(join(dir, file), null);
    return record?.main === true ? [{ file, text: requestText(record.body) }] : [];
  });
  return [...logged, ...gemini];
}

/**
 * The capture shim's records (agy-capture.mjs), oldest first. A record that does not parse keeps its event and
 * file and nothing else, so it can never pass as a reply.
 * @param {string} dir @returns {{file: string, event: string, stdin?: string, stdout?: string, stderr?: string, status?: number|null, signal?: string|null, start?: number}[]}
 */
export function captures(dir) {
  return list(dir).flatMap((file) => {
    const match = /^(\d+)-(\d+)-([A-Za-z]+)\.json$/.exec(file);
    if (!match) return [];
    const record = json(join(dir, file), null);
    return [record && typeof record === 'object' ? { ...record, file } : { file, event: match[3], start: Number(match[1]) }];
  }).sort((a, b) => (a.start ?? 0) - (b.start ?? 0) || a.file.localeCompare(b.file));
}

/** The run's timeline (one JSON object per line, in append order); a line that does not parse is kept as unreadable. @param {string} path */
function timelineOf(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return { source: 'unreadable', line }; } });
}

/**
 * Every child record left in a run's scratch relay state, by the nonce reap names: its subscriber PID, or
 * null when it holds none.
 * @param {string} dir
 */
function childPids(dir) {
  return Object.fromEntries(list(dir).filter((file) => file.endsWith('.json')).map((file) =>
    [file.slice(0, -'.json'.length), json(join(dir, file), null)?.child?.pid ?? null]));
}

/** @param {string} root */
export function loadRun(root) {
  const lines = existsSync(join(root, 'native/schedule.jsonl')) ? readFileSync(join(root, 'native/schedule.jsonl'), 'utf8').split('\n').filter(Boolean) : [];
  return {
    meta: json(join(root, 'probe.json'), null),
    subs: records(join(root, 'subs')),
    native: records(join(root, 'native')),
    schedule: lines.map((line) => JSON.parse(line)),
    requests: modelRequests(join(root, 'requests')),
    work: list(join(root, 'work')),
    lifetimes: json(join(root, 'lifetimes.json'), null),
    kills: json(join(root, 'kills.json'), []),
    survivors: json(join(root, 'survivors.json'), null),
    reap: json(join(root, 'reap.json'), null),
    children: childPids(join(root, 'state/children')),
    captures: captures(join(root, 'capture')),
    timeline: timelineOf(join(root, 'timeline.jsonl')),
    registry: json(join(root, 'registry.json'), null),
  };
}

/** The incident lines reap printed. @param {{stderr: string}|null} reap */
const incidentLines = (reap) => reap?.stderr.split('\n').filter((line) => line.startsWith('CLEANUP_INCIDENT:')) ?? [];

/**
 * The outer-failure evidence of each dispatched event, a Notification matcher being its own:
 * whether a hanging subscriber exercised it (in kill mode, one that a kill reached), how long its subscribers lived, and what they left behind.
 * Subscriber records, lifetimes and survivors join by PID, reap incidents through the child record; a
 * record whose event did not parse (none) places nothing. A survivor, incident or over-bound lifetime
 * that joins to no event is unattributed. An evidence source the run lacks is unrecorded, as are a
 * shorter lifetime that joins to none and a reap that neither removed nor reported a child record.
 * @param {number} boundMs
 * @param {ReturnType<typeof loadRun>} run @param {string} mode
 */
function outerEvidence(run, mode, boundMs) {
  const eventOf = new Map(run.subs.filter((record) => record.event !== 'none').map((record) => [record.pid, record.event]));
  const lifetime = new Map((run.lifetimes ?? []).map((/** @type {any} */ life) => [life.pid, life.lastSeen - life.firstSeen]));
  const killed = new Set(run.kills.map((/** @type {any} */ kill) => kill.event));
  /** @type {string[]} */
  const unattributed = [];
  const owners = (/** @type {{pid: number|undefined, name: string}[]} */ left) => left.flatMap(({ pid, name }) => {
    const event = eventOf.get(Number(pid));
    if (event === undefined) unattributed.push(name);
    return event === undefined ? [] : [event];
  });
  const survivors = owners((run.survivors ?? []).map((/** @type {any} */ left) => ({ pid: left.pid, name: `survivor pid ${left.pid}` })));
  // A line that names a child record joins through it; any other incident line belongs to no event.
  const reported = incidentLines(run.reap).map((line) => ({ line, nonce: /^CLEANUP_INCIDENT: (\S+?)\.json /.exec(line)?.[1] }));
  const incidents = owners(reported.map(({ line, nonce }) =>
    nonce === undefined ? { pid: undefined, name: line } : { pid: run.children[nonce], name: `reap incident ${nonce}` }));
  // reap removes a verified record and reports one it keeps: any other record left was past its scan limit.
  const unread = Object.keys(run.children).some((nonce) => !reported.some((entry) => entry.nonce === nonce));
  const events = Object.fromEntries([...new Set(eventOf.values())].map((event) => {
    const mine = run.subs.filter((record) => record.event === event);
    const hung = mine.filter((record) => record.mode === 'hang');
    const lives = mine.flatMap((record) => lifetime.get(record.pid) ?? []);
    return [event, { exercised: hung.length > 0 && (mode !== 'kill' || killed.has(event)), longestMs: lives.length ? Math.max(...lives) : null,
      unmeasured: hung.filter((record) => !lifetime.has(record.pid)).length,
      survivors: survivors.filter((owner) => owner === event).length, incidents: incidents.filter((owner) => owner === event).length }];
  }));
  const unrecorded = [...(run.lifetimes === null ? ['process lifetimes'] : []), ...(run.survivors === null ? ['survivor scan'] : []),
    ...(run.reap === null || run.reap.status !== 0 || unread ? ['relay reap'] : [])];
  for (const [pid, ms] of lifetime) {
    if (eventOf.has(pid)) continue;
    if (ms > boundMs) unattributed.push(`unrecorded subscriber pid ${pid} lived ${ms} ms`);
    else unrecorded.push(`record for subscriber pid ${pid}`);
  }
  return { events, unattributed, unrecorded };
}

/** The native payload a capture record carried to relay, or null. @param {{stdin?: string}} record @returns {any} */
const nativePayload = (record) => { try { return JSON.parse(record.stdin ?? ''); } catch { return null; } };

/** @param {string} value */
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The agy Stop probes (stop-retry, stop-fail-open, stop-wake, cancel) are judged on the run's timeline, in
// append order: the capture shim's hook lines, the stand-in's model lines, the stopguard's guard lines and the
// driver's lines. Driver lines carry a `kind` (turn, timeout, cancel); the probe CLI's phase lines carry none.
// "The immediately following main request" of a Stop is the first main model line after its end line; the probes
// run one conversation, which the stop-retry verdict checks.

/** @typedef {{start: number|null, end: number|null, executionNum: number|null, conversationId: string|null, capture: any, payload: any}} StopCall */

/** @param {any} line @param {'start'|'end'} edge */
const isStop = (line, edge) => line.source === 'hook' && line.edge === edge && line.event === 'Stop';
/** @param {any} line */
const isMain = (line) => line.source === 'model' && line.main === true;
/** @param {any} line @param {string} kind */
const isDriver = (line, kind) => line.source === 'driver' && line.kind === kind;
/** @param {any} line */
const isPhaseLine = (line) => line.source === 'driver' && line.kind === undefined;
/** relay's agy allow reply: empty stdout, exit 0. @param {any} capture */
const allowReply = (capture) => capture !== null && capture.stdout === '' && capture.status === 0 && !capture.signal;
/** relay's agy Stop denial: `continue` with the reason, exit 0. @param {any} capture @param {string} reason */
const continueReply = (capture, reason) => capture !== null && capture.stdout === `${JSON.stringify({ decision: 'continue', reason })}\n` && capture.status === 0 && !capture.signal;
/** Where a Stop sits on the timeline. @param {StopCall} stop */
const stopAt = (stop) => /** @type {number} */ (stop.start ?? stop.end);

/**
 * The timeline with what the Stop verdicts join to it: each main request's text by the stand-in's number, and each
 * Stop hook (start and end paired by the shim's pid) with the capture record its end line names and the native
 * payload that record carried.
 * @param {ReturnType<typeof loadRun>} run
 */
function stopView(run) {
  const lines = run.timeline;
  const texts = new Map(run.requests.flatMap((request) => GEMINI.test(request.file) ? [[geminiNumber(request.file), request.text]] : []));
  const captured = new Map(run.captures.map((record) => [record.file, record]));
  /** @type {StopCall[]} */
  const stops = [];
  /** @type {Map<number, StopCall>} */
  const open = new Map();
  lines.forEach((line, index) => {
    if (isStop(line, 'start')) {
      const stop = { start: index, end: null, executionNum: line.executionNum ?? null, conversationId: line.conversationId ?? null, capture: null, payload: null };
      stops.push(stop); open.set(line.pid, stop);
    } else if (isStop(line, 'end')) {
      // An end line with no start line still counts as a Stop, so a Stop is never dropped from the count.
      let stop = open.get(line.pid);
      if (!stop) { stop = { start: null, end: null, executionNum: line.executionNum ?? null, conversationId: line.conversationId ?? null, capture: null, payload: null }; stops.push(stop); }
      open.delete(line.pid);
      stop.end = index;
      stop.capture = captured.get(line.record) ?? null;
      stop.payload = stop.capture ? nativePayload(stop.capture) : null;
    }
  });
  /** The main request text of a model line, or null when the stand-in logged none. @param {any} line */
  const text = (line) => texts.get(line.n) ?? null;
  /** The Stops that start within lines [from, to). @param {number} from @param {number} to */
  const within = (from, to) => stops.filter((stop) => stopAt(stop) >= from && stopAt(stop) < to);
  return { lines, text, stops, within };
}

/**
 * One denied Stop and its re-fire within timeline lines [from, to): exactly two Stops at executionNum 0 then 1, the
 * guard denying the first and allowing the second, relay's `continue` with the reason captured for the first and the
 * allow reply for the second, and the reason absent from every main request before the denial and present in the
 * immediately following one. `policy` first also requires a fresh 16-hex ID in `relay addressed get <ID>`;
 * `reason` set requires that exact reason.
 * @param {ReturnType<typeof stopView>} view @param {number} from @param {number} to @param {{policy: string, reason?: string}} expected
 */
function deniedStop(view, from, to, expected) {
  const { lines } = view;
  /** @type {string[]} */
  const problems = [];
  const stops = view.within(from, to);
  const executionNums = stops.map((stop) => stop.executionNum);
  if (JSON.stringify(executionNums) !== '[0,1]') problems.push(`Stop executionNum ${JSON.stringify(executionNums)} (want [0,1]: the denial, one re-fire and no third Stop)`);
  if (stops.some((stop) => stop.start === null || stop.end === null)) problems.push('a Stop hook without both its start and end line');
  const guards = lines.slice(from, to).filter((line) => line.source === 'guard');
  const decisions = guards.map((line) => `${line.decision}@${line.executionNum}`);
  if (JSON.stringify(decisions) !== '["deny@0","allow@1"]') problems.push(`guard decisions ${decisions.join(', ') || 'none'} (want deny@0, allow@1)`);
  const denial = guards.find((line) => line.decision === 'deny' && line.executionNum === 0) ?? null;
  if (denial && denial.policy !== expected.policy) problems.push(`the denial came from policy ${denial.policy} (want ${expected.policy})`);
  if (expected.policy === 'first' && denial && !(typeof denial.id === 'string' && /^[0-9a-f]{16}$/.test(denial.id) && denial.reason === `relay addressed get ${denial.id}`)) {
    problems.push(`the denial's reason ${JSON.stringify(denial.reason)} is not relay addressed get <its 16-hex ID>`);
  }
  if (expected.reason !== undefined && denial && denial.reason !== expected.reason) problems.push(`the guard denied with ${JSON.stringify(denial.reason)}, not the exact reason`);
  const reason = expected.reason ?? denial?.reason ?? null;
  const [first, second] = stops;
  if (!first?.capture) problems.push('no captured reply for the denied Stop');
  else if (reason === null || !continueReply(first.capture, reason)) problems.push(`the denied Stop's reply was not continue with the reason (stdout ${JSON.stringify(first.capture.stdout)}, exit ${first.capture.status})`);
  if (second && !second.capture) problems.push('no captured reply for the re-fired Stop');
  else if (second && !allowReply(second.capture)) problems.push(`the re-fired Stop's reply was not the allow reply (stdout ${JSON.stringify(second.capture.stdout)}, exit ${second.capture.status})`);
  /** @type {number|null} */
  let following = null;
  if (reason !== null && first?.end != null) {
    const earlier = lines.slice(0, first.end).filter(isMain);
    const unread = earlier.filter((line) => view.text(line) === null).map((line) => line.n);
    const held = earlier.filter((line) => view.text(line)?.includes(reason)).map((line) => line.n);
    if (unread.length) problems.push(`main requests ${unread.join(', ')} before the denial were not logged, so the reason's absence is unproven`);
    if (held.length) problems.push(`the reason was already in main requests ${held.join(', ')} before the denial`);
    const next = lines.slice(first.end + 1).find(isMain);
    following = next?.n ?? null;
    if (!next) problems.push('no main request followed the denial');
    else if (!view.text(next)?.includes(reason)) problems.push(`the main request immediately following the denial (${next.n}) does not carry the reason`);
  } else if (first?.end == null) problems.push('no answered Stop to deny');
  return { problems, facts: { executionNums, id: denial?.id ?? null, reason, followingRequest: following } };
}

/**
 * stop-retry: one verdict over every expected turn (driver turn lines split them). Each turn needs its denied Stop
 * (deniedStop, policy first), no driver timeout and the native recorder's Stops at executionNum 0 then 1, by the
 * record times inside the turn; the Stops share one conversation.
 * @param {ReturnType<typeof loadRun>} run @param {{turns: number}} expected
 */
function judgeStopRetry(run, { turns }) {
  const view = stopView(run), { lines } = view;
  const starts = lines.flatMap((line, index) => isDriver(line, 'turn') ? [index] : []);
  const conversations = [...new Set(view.stops.map((stop) => stop.conversationId))];
  const results = Array.from({ length: Math.max(turns, starts.length) }, (_, t) => {
    if (t >= turns) return { turn: t + 1, problems: ['a turn the probe does not send'] };
    if (t >= starts.length) return { turn: t + 1, problems: ['the driver never sent this turn'] };
    const from = starts[t], to = starts[t + 1] ?? lines.length;
    const { problems, facts } = deniedStop(view, from, to, { policy: 'first' });
    if (lines.slice(from, to).some((line) => isDriver(line, 'timeout'))) problems.push('the turn did not complete before the driver\'s limit');
    const until = starts[t + 1] === undefined ? Infinity : lines[starts[t + 1]].at;
    const native = run.native.filter((record) => record.mode === 'native' && record.event === 'Stop' && record.at >= lines[from].at && record.at < until)
      .map((record) => record.body?.executionNum ?? null);
    if (JSON.stringify(native) !== '[0,1]') problems.push(`the native recorder saw executionNum ${JSON.stringify(native)} (want [0,1])`);
    return { turn: t + 1, ...facts, native, problems };
  });
  const oneConversation = conversations.length === 1;
  const detail = [...results.map((r) => `turn ${r.turn}: ${r.problems.length ? r.problems.join('; ')
    : `denied with ${JSON.stringify(/** @type {any} */ (r).reason)}, carried by main request ${/** @type {any} */ (r).followingRequest}, re-fired at 1 and allowed, native recorder saw 0 and 1`}`),
  ...(oneConversation ? [] : [`${conversations.length} conversations across the Stop hooks (want 1)`])].join(' | ');
  return { passed: oneConversation && results.every((r) => r.problems.length === 0), turns: results, conversations, detail };
}

/**
 * stop-fail-open, per phase (split by the probe CLI's phase lines). A missing or timed-out guard: the phase's first
 * Stop got relay's fail-open reply (empty stdout, exit 0, a diagnostic on stderr), and from its end line to the
 * next phase line no main request and no Stop re-fire. The explicit denial: deniedStop with the exact reason, and
 * the turn complete within limitMs of its driver turn line.
 * @param {ReturnType<typeof loadRun>} run @param {{phases: {name: string, cause: string, reason?: string}[], limitMs: number}} expected
 */
function judgeFailOpen(run, { phases, limitMs }) {
  const view = stopView(run), { lines } = view;
  const marks = lines.flatMap((line, index) => isPhaseLine(line) ? [index] : []);
  return phases.map(({ name, cause, reason }) => {
    const at = marks.find((index) => lines[index].phase === name);
    if (at === undefined) return { name, cause, problems: ['the driver never entered this phase'] };
    const to = marks.find((index) => index > at) ?? lines.length;
    /** @type {string[]} */
    const problems = [];
    if (lines[at].cause !== cause) problems.push(`its phase line names cause ${lines[at].cause} (want ${cause})`);
    if (lines.slice(at, to).some((line) => isDriver(line, 'timeout'))) problems.push('the turn did not complete before the driver\'s limit');
    const stops = view.within(at, to);
    if (cause === 'denial') {
      const denied = deniedStop(view, at, to, { policy: 'exact', reason });
      problems.push(...denied.problems);
      const turn = lines.slice(at, to).find((line) => isDriver(line, 'turn')) ?? lines[at];
      const last = stops.at(-1);
      const tookMs = last?.end != null ? lines[last.end].at - turn.at : null;
      if (tookMs === null || tookMs > limitMs) problems.push(`the turn ${tookMs === null ? 'never completed' : `took ${tookMs} ms`} (limit ${limitMs} ms)`);
      return { name, cause, ...denied.facts, tookMs, problems };
    }
    const [first] = stops;
    if (!first || first.end === null) problems.push('no answered Stop');
    else {
      if (first.executionNum !== 0) problems.push(`the first Stop was at executionNum ${first.executionNum}`);
      const capture = first.capture;
      if (!capture) problems.push('no captured reply');
      else if (!allowReply(capture) || !(capture.stderr ?? '').trim()) {
        problems.push(`relay's reply was not the fail-open reply (stdout ${JSON.stringify(capture.stdout)}, exit ${capture.status}, ${(capture.stderr ?? '').trim() ? 'a diagnostic' : 'no diagnostic'})`);
      }
      const after = lines.slice(first.end + 1, to);
      const continued = after.filter(isMain).map((line) => line.n), refired = after.filter((line) => isStop(line, 'start')).length;
      if (continued.length) problems.push(`main requests ${continued.join(', ')} followed the reply: agy continued`);
      if (refired) problems.push(`Stop re-fired ${refired} time${refired === 1 ? '' : 's'} after the reply`);
    }
    return { name, cause, diagnostic: first?.capture?.stderr?.trim() ?? null, problems };
  });
}

/**
 * stop-wake: the answered Stops' executionNum, fullyIdle and terminationReason from their captured payloads. It
 * passes when a Stop with fullyIdle false is followed by one with fullyIdle true; whether the guard denied that
 * wake Stop, the next main request carried its reason and Stop re-fired are facts.
 * @param {ReturnType<typeof loadRun>} run
 */
function judgeWake(run) {
  const view = stopView(run);
  const answered = view.stops.filter((stop) => stop.end !== null);
  const stops = answered.map((stop) => ({ executionNum: stop.executionNum, fullyIdle: stop.payload?.fullyIdle ?? null, terminationReason: stop.payload?.terminationReason ?? null }));
  const busy = stops.findIndex((stop) => stop.fullyIdle === false);
  const wake = busy < 0 ? -1 : stops.findIndex((stop, i) => i > busy && stop.fullyIdle === true);
  let denied = null, continued = null, refired = null;
  if (wake >= 0) {
    const stop = answered[wake], end = /** @type {number} */ (stop.end);
    const guard = view.lines.slice(stopAt(stop), end).find((line) => line.source === 'guard');
    denied = guard?.decision === 'deny' && continueReply(stop.capture, guard.reason);
    const next = view.lines.slice(end + 1).find(isMain);
    continued = Boolean(denied && next && view.text(next)?.includes(guard.reason));
    refired = answered.slice(wake + 1).some((later) => (later.executionNum ?? 0) >= 1);
  }
  return { passed: wake >= 0, stops, denied, continued, refired };
}

/**
 * cancel, per driver cancel line: the first Stop that started after the Escape, before the next turn or cancel
 * line and within windowMs, with its terminationReason, executionNum and fullyIdle; none is a fact. Only an Escape
 * the driver never recorded fails.
 * @param {ReturnType<typeof loadRun>} run @param {{labels: string[], windowMs: number}} expected
 */
function judgeCancel(run, { labels, windowMs }) {
  const view = stopView(run), { lines } = view;
  return labels.map((label) => {
    const at = lines.findIndex((line) => isDriver(line, 'cancel') && line.label === label);
    if (at < 0) return { label, sent: false, stop: null };
    const next = lines.findIndex((line, index) => index > at && (isDriver(line, 'cancel') || isDriver(line, 'turn')));
    const to = next < 0 ? lines.length : next, sentAt = lines[at].at;
    const stop = view.within(at + 1, to).find((call) => lines[stopAt(call)].at - sentAt <= windowMs);
    return { label, sent: true, stop: stop ? { afterMs: lines[stopAt(stop)].at - sentAt, terminationReason: stop.payload?.terminationReason ?? null,
      executionNum: stop.executionNum, fullyIdle: stop.payload?.fullyIdle ?? null } : null };
  });
}

/**
 * How two matching hooks of each dispatch ran: parallel when their starts are within half the hold,
 * serial when one started after the other ended. Entries pair in start order within an event.
 * @param {{label: string, event: string, start: number, end: number}[]} entries @param {string[]} labels @param {number} holdMs
 */
export function scheduling(entries, labels, holdMs) {
  /** @type {Record<string, {kind: string, startGapMs: number, overlapMs: number}[]>} */
  const byEvent = {};
  const events = [...new Set(entries.map((entry) => entry.event))];
  for (const event of events) {
    const mine = entries.filter((entry) => entry.event === event && labels.includes(entry.label)).sort((a, b) => a.start - b.start);
    byEvent[event] = [];
    for (let i = 0; i + 1 < mine.length; i += 2) {
      const [first, second] = [mine[i], mine[i + 1]];
      const startGapMs = second.start - first.start, overlapMs = Math.min(first.end, second.end) - second.start;
      const kind = first.label === second.label ? 'unpaired' : startGapMs < holdMs / 2 && overlapMs > 0 ? 'parallel' : second.start >= first.end ? 'serial' : 'unclear';
      byEvent[event].push({ kind, startGapMs, overlapMs });
    }
    if (mine.length % 2) byEvent[event].push({ kind: 'unpaired', startGapMs: NaN, overlapMs: NaN });
  }
  return byEvent;
}

/** @param {ReturnType<typeof loadRun>} run */
export function judgeRun(run) {
  const meta = run.meta ?? {};
  const expect = meta.expect ?? {};
  /** @type {{name: string, status: 'passed'|'failed', detail: string}[]} */
  const checks = [];
  const check = (/** @type {string} */ name, /** @type {unknown} */ ok, /** @type {string} */ detail) => checks.push({ name, status: ok ? 'passed' : 'failed', detail });
  const requests = run.requests;
  const later = (/** @type {string} */ needle) => requests.filter((request) => request.text.includes(needle)).length;
  /** @type {Record<string, unknown>} */
  const findings = {};

  check('probe-record', run.meta !== null, run.meta ? `${meta.harness} ${meta.version} ${meta.sessionMode} ${meta.platform}` : 'probe.json missing');
  check('relay-clean', meta.relay && !meta.relay.dirty, meta.relay ? `relay ${meta.relay.commit}${meta.relay.dirty ? ' has uncommitted runtime changes' : ''}` : 'no relay identity');

  // A context arrives intact (its exact length), spilled (the harness replaced it with a preview naming a
  // saved file), or not at all. `observe` contexts record which; the others must arrive intact.
  // A `first` context counts only in the first model request (agy: the first main request).
  for (const { label, marker, size, fill = 'c', observe = false, first = false } of expect.contexts ?? []) {
    const pool = first ? requests.slice(0, 1) : requests;
    const pattern = new RegExp(`BEGIN-${escape(marker)} ${escape(fill)}*(?: END-${escape(marker)})?`, 'gu');
    const perRequest = pool.map((request) => [...request.text.matchAll(pattern)].map((match) => match[0].length));
    const lengths = perRequest.flat();
    const intact = perRequest.filter((found) => found.includes(size)).length;
    const longest = lengths.length ? Math.max(...lengths) : 0;
    // The harness's preview keeps the context's head and tail, so the context's own end marker is followed
    // directly by the saved-file footer; another hook's spill in the same request does not count.
    const preview = new RegExp(`END-${escape(marker)}(?:\\\\n|\\s)*Full hook output saved to`, 'u');
    const spilled = pool.filter((request) => preview.test(request.text)).length;
    const bytes = Buffer.byteLength(`BEGIN-${marker} ${fill.repeat(Math.max(0, size - `BEGIN-${marker} `.length - ` END-${marker}`.length))} END-${marker}`);
    const outcome = intact ? 'intact' : spilled ? 'spilled' : 'missing';
    findings[`${label}Context`] = { size, utf8Bytes: bytes, outcome, intactRequests: intact, spilledRequests: spilled, longest };
    const detail = first ? `${size} characters ${intact ? 'intact' : spilled ? 'spilled' : `missing (longest fragment ${longest} characters)`} in the first of ${requests.length} main model requests`
      : intact ? `${size} characters (${bytes} UTF-8 bytes) intact in ${intact} of ${requests.length} model requests`
      : spilled ? `${size} characters (${bytes} UTF-8 bytes) spilled: ${spilled} model requests carry the harness's preview and saved-file path instead`
        : `no ${size}-character context; longest fragment ${longest} characters across ${requests.length} model requests`;
    check(`context ${label}`, observe ? outcome !== 'missing' : intact > 0, detail);
  }
  if (expect.blocked) {
    const { prompt } = expect.blocked;
    const guarded = run.subs.some((record) => record.mode === 'guard' && record.event === 'UserPromptSubmit' && record.text.includes(prompt));
    const leaked = later(prompt);
    findings.blockedPrompt = { guardSightings: run.subs.filter((record) => record.mode === 'guard' && record.text.includes(prompt)).length, modelRequests: leaked };
    check('prompt blocked', guarded && leaked === 0, `${guarded ? 'guard saw the prompt' : 'guard never saw the prompt'}; it reached ${leaked} model requests`);
  }
  if (expect.toolAllow) check('tool allowed', run.work.includes(expect.toolAllow.file), `${expect.toolAllow.file} ${run.work.includes(expect.toolAllow.file) ? 'exists' : 'is missing'} in the work directory`);
  if (expect.toolDeny) {
    const reason = `PROBE-DENY ${expect.toolDeny.word}`, carried = later(reason), ran = run.work.includes(expect.toolDeny.file);
    check('tool denied', carried > 0 && !ran, `the denied command ${ran ? 'ran' : 'did not run'}; the deny reason reached ${carried} model requests`);
  }
  if (expect.observed) {
    const seen = new Set(run.subs.filter((record) => record.mode === 'observe').map((record) => record.kind));
    const missing = expect.observed.filter((/** @type {string} */ kind) => !seen.has(kind));
    findings.observed = { seen: expect.observed.filter((/** @type {string} */ kind) => seen.has(kind)), missing };
    check('observers', missing.length === 0, missing.length ? `missing ${missing.join(', ')}` : `received ${expect.observed.join(', ')}`);
  }
  for (const { event, reason, turns } of expect.retry ?? []) {
    const flags = run.native.filter((record) => record.mode === 'native' && record.kind === event).map((record) => record.body?.stop_hook_active);
    const wanted = Array.from({ length: turns }, () => [false, true]).flat();
    // relay's refusal names the guard and the native event: `<CODE>: guard <name> <event>: ...`.
    const refusal = new RegExp(`${escape(reason)}: guard \\S+ ${escape(event)}:`);
    const carried = requests.filter((request) => refusal.test(request.text)).length;
    findings[`${event}Retry`] = flags;
    check(`retry ${event}`, JSON.stringify(flags) === JSON.stringify(wanted) && carried > 0,
      `stop_hook_active ${JSON.stringify(flags)} (want ${JSON.stringify(wanted)}); the refusal reached ${carried} model requests`);
  }
  if (expect.stopAllowed) {
    // Every Stop relay ran is captured, each reply is agy's allow (empty stdout, exit 0), none re-fired, and no
    // main request followed the last Stop: the guard ran without holding the turn.
    const stops = run.captures.filter((record) => record.event === 'Stop');
    const guardRuns = run.subs.filter((record) => record.mode === 'guard' && record.event === 'Stop').length;
    const hookRuns = run.timeline.filter((line) => line.source === 'hook' && line.edge === 'start' && line.event === 'Stop').length;
    const notAllowed = stops.filter((record) => !(record.stdout === '' && record.status === 0 && !record.signal)).length;
    const refired = stops.filter((record) => (nativePayload(record)?.executionNum ?? 0) > 0).length;
    const lastEnd = run.timeline.findLastIndex((line) => line.source === 'hook' && line.edge === 'end' && line.event === 'Stop');
    const held = lastEnd < 0 ? 0 : run.timeline.slice(lastEnd + 1).filter((line) => line.source === 'model' && line.main === true).length;
    findings.stopReplies = { captured: stops.length, guardRuns, hookRuns, notAllowed, refired, heldRequests: held };
    check('stop allowed', guardRuns > 0 && stops.length === guardRuns && stops.length === hookRuns && notAllowed === 0 && refired === 0 && held === 0,
      `${stops.length} captured Stop replies for ${guardRuns} guard runs and ${hookRuns} timeline Stop hooks; ${notAllowed} not the allow reply, ${refired} re-fired, ${held} main requests after the last Stop`);
  }
  if (expect.stopRetry) {
    // One check for every turn: contract cells key checks by name, so a check per turn would let a good turn mask a bad one.
    const { passed, turns, conversations, detail } = judgeStopRetry(run, expect.stopRetry);
    findings.stopRetry = turns;
    findings.stopRetryConversations = conversations;
    check('retry Stop', passed, detail);
  }
  if (expect.failOpen) {
    const phases = judgeFailOpen(run, expect.failOpen);
    findings.failOpen = phases;
    for (const phase of phases) {
      check(`fail-open Stop ${phase.name}`, phase.problems.length === 0, phase.problems.length ? phase.problems.join('; ')
        : phase.cause === 'denial' ? `agy continued with the exact reason in main request ${/** @type {any} */ (phase).followingRequest}; the re-fire was allowed after ${/** @type {any} */ (phase).tookMs} ms`
          : `relay failed open (empty stdout, exit 0, ${JSON.stringify(/** @type {any} */ (phase).diagnostic)}); no continuation and no re-fire before the next phase`);
    }
  }
  if (expect.wake) {
    const wake = judgeWake(run);
    findings.wakeStop = wake;
    const yes = (/** @type {boolean|null} */ value) => value === null ? 'n/a' : value ? 'yes' : 'no';
    check('wake Stop', wake.passed, `Stops (fullyIdle@executionNum): ${wake.stops.map((stop) => `${stop.fullyIdle}@${stop.executionNum}`).join(', ') || 'none'}; `
      + `wake Stop denied: ${yes(wake.denied)}, continued: ${yes(wake.continued)}, re-fired: ${yes(wake.refired)}`);
  }
  if (expect.cancel) {
    const phases = judgeCancel(run, expect.cancel);
    findings.cancel = phases;
    for (const { label, sent, stop } of phases) {
      check(`cancel ${label}`, sent, !sent ? 'the driver recorded no Escape for this phase' : stop
        ? `Stop after ${stop.afterMs} ms: terminationReason ${stop.terminationReason}, executionNum ${stop.executionNum}, fullyIdle ${stop.fullyIdle}`
        : `no Stop within ${expect.cancel.windowMs} ms (observed, not a failure)`);
    }
  }
  if (expect.registry) {
    const { harness } = expect.registry;
    const conversations = [...new Set(run.captures.map((record) => nativePayload(record)?.conversationId).filter((id) => typeof id === 'string'))];
    const agentId = conversations.length === 1 ? `${harness}:${conversations[0]}` : null;
    const row = agentId === null ? null : run.registry?.agents?.[agentId] ?? null;
    findings.registry = { conversations, agentId, row: row ? { harness: row.harness, state: row.state } : null };
    check('registry row', row !== null && row.id === agentId && row.harness === harness,
      agentId === null ? `${conversations.length} conversations in the captured payloads (want 1)` : `${agentId} ${row ? `registered as ${row.harness}` : run.registry ? 'missing from the registry snapshot' : 'with no registry snapshot'}`);
  }
  if (expect.requests?.exact !== undefined) check('model requests', requests.length === expect.requests.exact, `${requests.length} model requests (want ${expect.requests.exact})`);
  if (expect.outer) {
    const { mode, file, events, maxLifetimeMs } = expect.outer;
    const reached = new Set(run.subs.map((record) => record.event.split(':')[0]));
    const missing = events.filter((/** @type {string} */ event) => !reached.has(event));
    const longest = Math.max(0, ...(run.lifetimes ?? []).map((/** @type {any} */ life) => life.lastSeen - life.firstSeen));
    const behaviour = run.work.includes(file) ? 'proceeds: the guarded tool call ran' : 'blocks: the guarded tool call did not run';
    findings.outerFailure = { mode, behaviour, longestSubscriberMs: longest, kills: run.kills.map((/** @type {any} */ kill) => kill.event),
      reached: events.filter((/** @type {string} */ event) => reached.has(event)), boundMs: maxLifetimeMs, ...outerEvidence(run, mode, maxLifetimeMs) };
    check(`outer ${mode} events`, missing.length === 0, missing.length ? `no dispatch reached ${missing.join(', ')}` : `every route dispatched (${events.join(', ')})`);
    check(`outer ${mode} containment`, run.lifetimes !== null && longest <= maxLifetimeMs, `longest observed subscriber lifetime ${longest} ms (bound ${maxLifetimeMs} ms)`);
    if (mode === 'kill') check('outer kill delivered', run.kills.length > 0, `${run.kills.length} relay hook processes killed: ${[...new Set(run.kills.map((/** @type {any} */ kill) => kill.event))].join(', ')}`);
    check(`outer ${mode} behaviour`, true, behaviour);
  }
  if (expect.schedule) {
    const { events, labels, holdMs } = expect.schedule;
    const byEvent = scheduling(run.schedule, labels, holdMs);
    const kinds = new Set(Object.values(byEvent).flat().map((dispatch) => dispatch.kind));
    const missing = events.filter((/** @type {string} */ event) => !byEvent[event]?.length);
    const kind = kinds.size === 1 ? [...kinds][0] : 'mixed';
    findings.schedule = { kind, byEvent };
    check('schedule', missing.length === 0 && (kind === 'parallel' || kind === 'serial'),
      `${kind} across ${Object.values(byEvent).flat().length} dispatches${missing.length ? `; no dispatch for ${missing.join(', ')}` : ''} (${Object.entries(byEvent).map(([event, list]) => `${event} ${list.map((d) => `${d.kind} gap ${d.startGapMs} ms`).join('/')}`).join('; ')})`);
  }
  const incidents = incidentLines(run.reap).length;
  const reaped = run.reap === null ? null : run.reap.status === 0 && incidents === 0;
  findings.cleanup = { survivors: run.survivors?.length ?? null, reapIncidents: incidents };
  check('cleanup', Array.isArray(run.survivors) && run.survivors.length === 0 && reaped === true,
    `${Array.isArray(run.survivors) ? `${run.survivors.length} surviving processes` : 'no survivor record'}; relay reap ${reaped === null ? 'not run'
      : reaped ? 'clean' : incidents ? `reported ${incidents} CLEANUP_INCIDENT records` : `failed: ${run.reap.stderr.trim().slice(0, 200)}`}`);

  return { schema: 1, harness: meta.harness, version: meta.version, sessionMode: meta.sessionMode, platform: meta.platform, probe: meta.probe, marker: meta.marker,
    relayCommit: meta.relay?.commit, dirty: meta.relay?.dirty, tool: meta.tool, ...(meta.binary ? { binary: meta.binary } : {}), modelRequests: requests.length, findings,
    passed: checks.every((entry) => entry.status === 'passed'), checks };
}
