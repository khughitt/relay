// @ts-check
// Evidence extraction for live probe runs: loadRun reads a run directory written by cli.mjs, and
// judgeRun turns it into named checks from the expectations recorded in probe.json. judgeRun is pure,
// so the verdict rules are tested without a harness.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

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

/**
 * Model requests that carry tools, in order; internal requests (titles, token counts) carry none.
 * @param {string} dir
 */
export function modelRequests(dir) {
  return list(dir).filter((file) => file.endsWith('.json') && !file.includes('count_tokens')).flatMap((file) => {
    const body = json(join(dir, file), null);
    return body && Array.isArray(body.tools) && body.tools.length > 0 ? [{ file, text: JSON.stringify(body) }] : [];
  });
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

/** @param {string} value */
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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
  for (const { label, marker, size, fill = 'c', observe = false } of expect.contexts ?? []) {
    const pattern = new RegExp(`BEGIN-${escape(marker)} ${escape(fill)}*(?: END-${escape(marker)})?`, 'gu');
    const perRequest = requests.map((request) => [...request.text.matchAll(pattern)].map((match) => match[0].length));
    const lengths = perRequest.flat();
    const intact = perRequest.filter((found) => found.includes(size)).length;
    const longest = lengths.length ? Math.max(...lengths) : 0;
    // The harness's preview keeps the context's head and tail, so the context's own end marker is followed
    // directly by the saved-file footer; another hook's spill in the same request does not count.
    const preview = new RegExp(`END-${escape(marker)}(?:\\\\n|\\s)*Full hook output saved to`, 'u');
    const spilled = requests.filter((request) => preview.test(request.text)).length;
    const bytes = Buffer.byteLength(`BEGIN-${marker} ${fill.repeat(Math.max(0, size - `BEGIN-${marker} `.length - ` END-${marker}`.length))} END-${marker}`);
    const outcome = intact ? 'intact' : spilled ? 'spilled' : 'missing';
    findings[`${label}Context`] = { size, utf8Bytes: bytes, outcome, intactRequests: intact, spilledRequests: spilled, longest };
    const detail = intact ? `${size} characters (${bytes} UTF-8 bytes) intact in ${intact} of ${requests.length} model requests`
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
    relayCommit: meta.relay?.commit, dirty: meta.relay?.dirty, tool: meta.tool, modelRequests: requests.length, findings,
    passed: checks.every((entry) => entry.status === 'passed'), checks };
}
