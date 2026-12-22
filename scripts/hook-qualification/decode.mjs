// @ts-check
// Rebuild and decode the exact synthetic inputs timed by run.mjs for latency-support evidence, and compare
// the raw native payloads a selection run recorded with them.
//
//   node decode.mjs --candidate CHECKOUT --workload FILE [--route ROUTE]... [--live RUN_DIR... --version V --mode M] MANIFEST_SET...
//
// A manifest's fixture is resolved relative to its set file, exactly as the runner resolves it.
// The JSON report keeps decoded status objects (including invalid fields) intact for the row evidence.
// With --live, each run must have been recorded at --version and --mode, every matcher case of each route's
// binding must be shown in it, and each of its payloads,
// decoded by the same checkout, may carry no decoded field and no shape of decoded entry the timed input
// lacks. --route limits the report to the named routes.
//
// agy: the manifest set is scripts/hook-qualification/agy-route-templates.json and each --live run an agy
// selection run (selection.mjs run --harness agy). Its version is the binary identity's (recordedVersion), its
// payloads from both conversations are compared, and SessionStart and Stop each have the one case `all`.
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { bindingCases, caseOf, routeOf } from './hook-settings.mjs';
import { buildTimedInput } from './run.mjs';
import { recordedVersion } from './selection.mjs';

function requireThat(/** @type {unknown} */ ok, /** @type {string} */ message) { if (!ok) throw new Error(message); }

const STATUSES = ['valid', 'missing', 'invalid'];
const isFact = (/** @type {any} */ node) => node !== null && typeof node === 'object' && !Array.isArray(node) && STATUSES.includes(node.status);
const typeOf = (/** @type {unknown} */ value) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

/**
 * Problems where a decoded live value carries what the decoded timed one lacks, at any depth. A fact
 * (`{status, value}`) relay decodes as present (valid or invalid) must be present in the timed input, and
 * a valid one is compared by the shape of its value: an object key the timed value lacks, a different type,
 * or an array entry whose shape no timed entry has is a problem. Scalars are compared by type only. A valid live scalar against an invalid timed one is a note: the timed path decoded the field
 * and rejected it. String lengths are benchmark parameters, not shapes.
 * @param {unknown} live @param {unknown} timed @param {string} path @returns {{problems: string[], notes: string[]}}
 */
export function cover(live, timed, path) {
  /** @type {string[]} */
  const problems = [], notes = [];
  const a = /** @type {any} */ (live), b = /** @type {any} */ (timed);
  if (isFact(a)) {
    if (a.status === 'missing') return { problems, notes };
    if (!isFact(b) || b.status === 'missing') return { problems: [`${path}: decoded ${a.status} live, missing from the timed input`], notes };
    if (a.status === 'invalid') return { problems, notes };
    if (b.status === 'invalid') {
      if (['array', 'object'].includes(typeOf(a.value))) problems.push(`${path}: a valid ${typeOf(a.value)} live, invalid in the timed input`);
      else notes.push(`${path}: valid live, invalid in the timed input`);
      return { problems, notes };
    }
    return cover(a.value, b.value, path);
  }
  if (typeOf(a) !== typeOf(b)) return { problems: [`${path}: live ${typeOf(a)}, timed ${typeOf(b)}`], notes };
  if (Array.isArray(a)) {
    a.forEach((entry, index) => {
      if (!b.some((/** @type {unknown} */ candidate) => cover(entry, candidate, '').problems.length === 0)) problems.push(`${path}[${index}]: no timed entry has this decoded shape`);
    });
  } else if (typeOf(a) === 'object') {
    for (const key of Object.keys(a)) {
      if (!Object.hasOwn(b, key)) {
        if (!(isFact(a[key]) && a[key].status === 'missing')) problems.push(`${path}.${key}: absent from the timed input`);
        continue;
      }
      const found = cover(a[key], b[key], `${path}.${key}`);
      problems.push(...found.problems); notes.push(...found.notes);
    }
  }
  return { problems, notes };
}

/** Compare one decoded live event with the decoded timed input. @param {any} live @param {any} timed */
export function coverage(live, timed) {
  const found = cover({ identity: live.identity, facts: live.facts, tool: live.tool, private: live.private },
    { identity: timed.identity, facts: timed.facts, tool: timed.tool, private: timed.private }, 'decoded');
  if (live.kind !== timed.kind) found.problems.unshift(`kind: live ${live.kind}, timed ${timed.kind}`);
  return found;
}

/** The decoded fields a timed input and a live payload are compared on. @param {any} event */
export const decodedOf = (event) => ({ kind: event.kind, cwd: event.cwd, identity: event.identity, facts: event.facts, tool: event.tool, private: event.private });

/**
 * The raw payloads one selection run recorded for a route's native event, one per distinct byte string
 * (every selected entry of one invocation receives the same bytes), with the run's version and mode.
 * @param {string} runDir @param {string} event
 */
function livePayloads(runDir, event) {
  const files = readdirSync(join(runDir, 'payloads')).filter((file) => file.startsWith(`${event}-`) && file.endsWith('.json')).sort();
  const distinct = new Map(files.map((file) => { const raw = readFileSync(join(runDir, 'payloads', file), 'utf8'); return [raw, file]; }));
  return [...distinct].map(([raw, file]) => ({ raw, file, value: JSON.parse(raw) }));
}

/**
 * Compare one selection run's live payloads for one route with its decoded timed inputs, per matcher case of the
 * route's binding. A case is compared with the manifest that names it (`case`), else with the one that names none. The
 * harness is the manifests' (else the run's); for agy the version is the recorded binary's and every payload of the
 * route's event, from each conversation, falls in case `all`.
 * @param {{runDir: string, inputs: {manifest: any, timed: any}[], version: string, mode: string, normalizeHookEvent: Function}} options
 *  inputs holds each manifest of the route with its decoded timed input
 */
export function compareLive({ runDir, inputs, version, mode, normalizeHookEvent }) {
  const probe = JSON.parse(readFileSync(join(runDir, 'probe.json'), 'utf8')), [{ manifest }] = inputs;
  const harness = manifest.harness ?? probe.harness ?? 'claude-code';
  const route = routeOf(manifest.event, harness);
  const recorded = recordedVersion(runDir, harness);
  const entries = JSON.parse(readFileSync(join(runDir, 'expected-entries.json'), 'utf8'))[route.event];
  requireThat(Array.isArray(entries) && entries.length > 0, `${runDir}: expected entries lack ${route.event}`);
  const cases = bindingCases(route, entries, harness);
  const work = join(runDir, 'work');
  const byCase = new Map(cases.map((item) => [item.name, /** @type {any[]} */ ([])]));
  for (const payload of livePayloads(runDir, route.event)) {
    const item = caseOf(route, cases, payload.value);
    if (item) byCase.get(item.name)?.push(payload);
  }
  const results = [...byCase].map(([name, payloads]) => {
    // Each manifest times one payload; only that payload's case has a timed input to compare live payloads with.
    const input = inputs.find((item) => item.manifest.case === name) ?? inputs.find((item) => item.manifest.case === undefined);
    const timedCase = input ? caseOf(route, cases, input.manifest.payload)?.name ?? null : null;
    /** @type {string[]} */
    const problems = payloads.length ? [] : ['case not shown'], notes = [];
    for (const payload of payloads) {
      if (!input) { problems.push(`${payload.file}: no manifest times this case`); continue; }
      try {
        const cwd = isAbsolute(payload.value?.cwd ?? '') ? payload.value.cwd : work;
        const decoded = decodedOf(normalizeHookEvent(manifest.harness, manifest.event, payload.raw, { invokingCwd: cwd }));
        const found = coverage(decoded, input.timed);
        problems.push(...found.problems.map((problem) => `${payload.file}: ${problem}`));
        notes.push(...found.notes.map((note) => `${payload.file}: ${note}`));
      } catch (error) {
        problems.push(`${payload.file}: decode failed: ${/** @type {any} */ (error).code ?? ''} ${/** @type {Error} */ (error).message}`);
      }
    }
    return { case: name, timed: name === timedCase, payloads: payloads.length, ok: problems.length === 0, problems, notes };
  });
  const versionOk = recorded === version, modeOk = probe.mode === mode;
  return { runDir, version: recorded, mode: probe.mode ?? null, versionOk, modeOk,
    ok: versionOk && modeOk && results.every((item) => item.ok), cases: results };
}

/** @param {unknown} error */
const errorOf = (error) => ({ error: { code: /** @type {any} */ (error).code ?? null, message: /** @type {Error} */ (error).message } });

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    candidate: { type: 'string' }, workload: { type: 'string' }, route: { type: 'string', multiple: true },
    live: { type: 'string', multiple: true }, version: { type: 'string' }, mode: { type: 'string' },
  } });
  requireThat(values.candidate && values.workload && positionals.length > 0,
    'usage: node decode.mjs --candidate CHECKOUT --workload FILE [--route ROUTE]... [--live RUN_DIR... --version V --mode M] (MANIFEST_SET[=ORIGINAL_FIXTURE])...');
  requireThat([values.version, values.mode].every((value) => (values.live === undefined) === (value === undefined)), '--live, --version and --mode go together');
  requireThat(values.mode === undefined || ['interactive', 'print'].includes(values.mode), '--mode must be interactive or print');
  const candidate = resolve(/** @type {string} */ (values.candidate));
  const workload = JSON.parse(readFileSync(resolve(/** @type {string} */ (values.workload)), 'utf8'));
  const payloadBytes = workload.qualification.payloadBytes;
  requireThat(Number.isSafeInteger(payloadBytes) && payloadBytes > 0, 'the workload needs a positive qualification.payloadBytes');
  const { normalizeHookEvent } = await import(pathToFileURL(join(candidate, 'src/adapters/hook-event.js')).href);
  const routes = values.route ?? null;
  const results = [];
  let failed = false;
  for (const argument of positionals) {
    const separator = argument.indexOf('=');
    const file = resolve(separator < 0 ? argument : argument.slice(0, separator));
    const originalFixture = separator < 0 ? null : argument.slice(separator + 1);
    requireThat(originalFixture === null || originalFixture.length > 0, `${argument}: the original fixture path is empty`);
    const set = JSON.parse(readFileSync(file, 'utf8'));
    const manifests = set.manifests ?? [set];
    requireThat(Array.isArray(manifests) && manifests.length > 0, `${file}: the manifest set names no routes`);
    /** @type {{manifest: any, timed: any, result: any}[]} */
    const inputs = [];
    for (const manifest of manifests) {
      if (routes !== null && !routes.includes(manifest.event)) continue;
      const fixture = originalFixture === null ? resolve(dirname(file), manifest.fixture) : resolve(originalFixture);
      const built = buildTimedInput(manifest, { fixture, payloadBytes });
      /** @type {any} */
      const result = {
        host: manifest.host ?? set.host, event: manifest.event, ...(manifest.case === undefined ? {} : { case: manifest.case }), cwd: built.cwd,
        bytes: Buffer.byteLength(built.input), padField: built.padField, paddedBytes: built.paddedBytes,
      };
      try {
        const event = normalizeHookEvent(manifest.harness, manifest.event, built.input, { invokingCwd: built.cwd });
        result.decoded = { kind: event.kind, cwd: event.cwd, identity: event.identity, facts: event.facts, private: event.private };
        inputs.push({ manifest, timed: decodedOf(event), result });
      } catch (error) {
        failed = true;
        result.decoded = errorOf(error);
      }
      results.push(result);
    }
    for (const { manifest, result } of values.live ? inputs : []) {
      // Every manifest of a route reports the whole route, so a case only one of them times is never a gap in the other.
      const route = inputs.filter((item) => item.manifest.event === manifest.event && item.manifest.harness === manifest.harness);
      try {
        result.live = /** @type {string[]} */ (values.live).map((runDir) => compareLive({ runDir: resolve(runDir), inputs: route,
          version: /** @type {string} */ (values.version), mode: /** @type {string} */ (values.mode), normalizeHookEvent }));
        if (!result.live.every((/** @type {any} */ item) => item.ok)) failed = true;
      } catch (error) { failed = true; result.decoded = errorOf(error); }
    }
  }
  requireThat(results.length > 0, 'no manifest matched --route');
  process.stdout.write(`${JSON.stringify({ schema: 1, results }, null, 2)}\n`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.exitCode = await main(); }
  catch (error) { process.stderr.write(`decode.mjs: ${/** @type {Error} */ (error).message}\n`); process.exitCode = 2; }
}
