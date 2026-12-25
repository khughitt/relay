// @ts-check
// Host contention parsing, load ceilings, preflight gating, and baseline-spread checks
// shared by scripts/hook-qualification/{run.mjs,judge.mjs}. Node built-ins only.
import { readFileSync } from 'node:fs';
import { loadavg } from 'node:os';

/** Required load snapshot keys recorded by run.mjs across every route phase. */
export const LOAD_SNAPSHOT_KEYS = Object.freeze([
  'start',
  'supervisorAlone',
  'warm',
  'cold',
  'missing',
  'timeout',
  'concurrent',
  'end',
]);

/** @type {readonly [string, readonly string[]][]} */
const REQUIRED_SPREADS = Object.freeze([
  ['warm', ['p95', 'p99', 'max']],
  ['cold', ['p99', 'max']],
  ['concurrent', ['p99', 'max']],
]);

/**
 * @typedef {{
 *   idleLoadPerCore: number,
 *   idleMinLoad1: number,
 *   maxLoadPerCore: number,
 *   maxMinLoad1: number,
 *   idleBaselineSpreadMs: {
 *     warm: { p95: number, p99: number, max: number },
 *     cold: { p99: number, max: number },
 *     concurrent: { p99: number, max: number },
 *   },
 * }} ContentionConfig
 */

/** @param {string} message @returns {never} */
function inputError(message) {
  throw Object.assign(new Error(message), { code: 'QUALIFICATION_INPUT' });
}

/** @param {unknown} v */
const positiveFinite = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
/** @param {unknown} v */
const nonNegativeFinite = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * Validates and returns workload.qualification.contention; refuses older frozen workload copies
 * that lack the block instead of falling back to defaults.
 * @param {any} workload
 * @returns {ContentionConfig}
 */
export function requireContention(workload) {
  const c = workload?.qualification?.contention;
  if (!c || typeof c !== 'object' || Array.isArray(c)) {
    inputError('workload is missing qualification.contention; regenerate any frozen workload copy from the current scripts/hook-qualification/workload.json');
  }
  for (const key of ['idleLoadPerCore', 'idleMinLoad1', 'maxLoadPerCore', 'maxMinLoad1']) {
    if (!positiveFinite(c[key])) inputError(`workload qualification.contention.${key} must be a positive finite number`);
  }
  const spreads = c.idleBaselineSpreadMs;
  if (!spreads || typeof spreads !== 'object' || Array.isArray(spreads)) {
    inputError('workload qualification.contention.idleBaselineSpreadMs is missing');
  }
  for (const [cond, quantiles] of REQUIRED_SPREADS) {
    const row = spreads[cond];
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      inputError(`workload qualification.contention.idleBaselineSpreadMs.${cond} is missing`);
    }
    for (const q of quantiles) {
      if (!nonNegativeFinite(row[q])) {
        inputError(`workload qualification.contention.idleBaselineSpreadMs.${cond}.${q} must be a non-negative finite number`);
      }
    }
  }
  return /** @type {ContentionConfig} */ (c);
}

/**
 * Parses the leading 1-minute load average float from a /proc/loadavg or formatted os.loadavg()
 * string, returning null when unavailable or invalid.
 * @param {unknown} text
 * @returns {number | null}
 */
export function parseLoad1(text) {
  if (typeof text !== 'string') return null;
  const token = text.trim().split(/\s+/, 1)[0];
  if (!token || !/^\d+(?:\.\d+)?$/.test(token)) return null;
  const value = Number(token);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Reads a 1-minute load snapshot string. Uses /proc/loadavg on Linux and formatted os.loadavg()
 * on other platforms; returns 'unavailable' if unreadable or non-finite.
 * @param {{ platform?: string, readProc?: () => string, osLoadavg?: () => number[] }} [deps]
 * @returns {string}
 */
export function readLoadSnapshot({
  platform = process.platform,
  readProc = () => readFileSync('/proc/loadavg', 'utf8'),
  osLoadavg = loadavg,
} = {}) {
  if (platform === 'linux') {
    try {
      const text = readProc().trim();
      return parseLoad1(text) === null ? 'unavailable' : text;
    } catch {
      return 'unavailable';
    }
  }
  try {
    const tuple = osLoadavg();
    if (!Array.isArray(tuple) || tuple.length < 3 || tuple.slice(0, 3).some((n) => typeof n !== 'number' || !Number.isFinite(n) || n < 0)) {
      return 'unavailable';
    }
    return tuple.slice(0, 3).map((n) => n.toFixed(2)).join(' ');
  } catch {
    return 'unavailable';
  }
}

/**
 * Effective 1-minute load1 ceiling for classifying an uncontended idle run.
 * @param {number} cpus
 * @param {ContentionConfig} contention
 */
export function idleLoad1Limit(cpus, contention) {
  return Math.max(contention.idleMinLoad1, contention.idleLoadPerCore * cpus);
}

/**
 * Effective 1-minute load1 ceiling for admitting a busy-host measurement.
 * @param {number} cpus
 * @param {ContentionConfig} contention
 */
export function maxLoad1Limit(cpus, contention) {
  return Math.max(contention.maxMinLoad1, contention.maxLoadPerCore * cpus);
}

/**
 * Computes the --measure preflight load1 ceiling from CLI options and workload contention config.
 * @param {{ cpus: number, contention: ContentionConfig, requireIdle?: boolean, maxLoadPerCore?: number }} options
 * @returns {number}
 */
export function resolvePreflightLimit({ cpus, contention, requireIdle = false, maxLoadPerCore = undefined }) {
  if (!Number.isInteger(cpus) || cpus < 1) inputError(`invalid CPU count ${cpus}`);
  if (requireIdle && maxLoadPerCore !== undefined) {
    inputError('--require-idle and --max-load-per-core are mutually exclusive');
  }
  if (maxLoadPerCore !== undefined) {
    if (!positiveFinite(maxLoadPerCore)) {
      inputError(`--max-load-per-core must be a positive finite number, got ${maxLoadPerCore}`);
    }
    return maxLoadPerCore * cpus;
  }
  return requireIdle ? idleLoad1Limit(cpus, contention) : maxLoad1Limit(cpus, contention);
}

/**
 * Evaluates preflight load before launching a --measure route.
 * @param {{ loadText: unknown, cpus: number, contention: ContentionConfig, requireIdle?: boolean, maxLoadPerCore?: number, allowContested?: boolean }} options
 * @returns {{ ok: boolean, load1: number | null, loadPerCore: number | null, limit: number, message: string | null }}
 */
export function checkPreflightLoad({
  loadText,
  cpus,
  contention,
  requireIdle = false,
  maxLoadPerCore = undefined,
  allowContested = false,
}) {
  const limit = resolvePreflightLimit({ cpus, contention, requireIdle, maxLoadPerCore });
  const load1 = parseLoad1(loadText);
  const loadPerCore = load1 === null ? null : load1 / cpus;
  if (allowContested || (load1 !== null && load1 <= limit)) {
    return { ok: true, load1, loadPerCore, limit, message: null };
  }
  const detail = load1 === null
    ? `load1 unavailable on ${cpus} CPUs (limit ${limit.toFixed(2)})`
    : `load1 ${load1.toFixed(2)} (${/** @type {number} */ (loadPerCore).toFixed(2)}/core on ${cpus} CPUs) exceeds limit ${limit.toFixed(2)}`;
  return {
    ok: false,
    load1,
    loadPerCore,
    limit,
    message: `contested host: ${detail}; rerun when load drops or queue an idle window`,
  };
}

/**
 * Summarizes the 8 required route load snapshots; fails closed (load1Max: null, exceededMaxLoad: true)
 * when cpus is invalid or any required snapshot is absent or unparseable.
 * @param {Record<string, unknown> | null | undefined} loadObj
 * @param {unknown} cpus
 * @param {ContentionConfig} contention
 * @returns {{ load1Max: number | null, loadPerCoreMax: number | null, idleLoad1Limit: number | null, maxLoad1Limit: number | null, exceededMaxLoad: boolean }}
 */
export function summarizeLoad(loadObj, cpus, contention) {
  const validCpus = typeof cpus === 'number' && Number.isInteger(cpus) && cpus >= 1;
  const idleLimit = validCpus ? idleLoad1Limit(cpus, contention) : null;
  const maxLimit = validCpus ? maxLoad1Limit(cpus, contention) : null;
  if (!validCpus || !loadObj || typeof loadObj !== 'object' || Array.isArray(loadObj)) {
    return { load1Max: null, loadPerCoreMax: null, idleLoad1Limit: idleLimit, maxLoad1Limit: maxLimit, exceededMaxLoad: true };
  }
  /** @type {number[]} */
  const parsed = [];
  for (const key of LOAD_SNAPSHOT_KEYS) {
    const value = parseLoad1(loadObj[key]);
    if (value === null) {
      return { load1Max: null, loadPerCoreMax: null, idleLoad1Limit: idleLimit, maxLoad1Limit: maxLimit, exceededMaxLoad: true };
    }
    parsed.push(value);
  }
  const load1Max = Math.max(...parsed);
  return {
    load1Max,
    loadPerCoreMax: load1Max / cpus,
    idleLoad1Limit: idleLimit,
    maxLoad1Limit: maxLimit,
    exceededMaxLoad: load1Max > /** @type {number} */ (maxLimit),
  };
}

/**
 * Whether every baseline tail spread Q_q(B) - B.p50 stays within contention.idleBaselineSpreadMs.
 * @param {Record<string, { p50: number, p95?: number, p99?: number, max?: number } | undefined>} baselineStats
 * @param {ContentionConfig} contention
 * @returns {boolean}
 */
export function spreadsWithinIdleFloor(baselineStats, contention) {
  for (const [cond, quantiles] of REQUIRED_SPREADS) {
    const stats = baselineStats[cond];
    if (!stats || typeof stats.p50 !== 'number' || !Number.isFinite(stats.p50)) return false;
    const floorRow = /** @type {Record<string, number>} */ (
      /** @type {Record<string, unknown>} */ (contention.idleBaselineSpreadMs)[cond]
    );
    for (const q of quantiles) {
      const val = /** @type {Record<string, number | undefined>} */ (stats)[q];
      if (typeof val !== 'number' || !Number.isFinite(val)) return false;
      if (val - stats.p50 > floorRow[q]) return false;
    }
  }
  return true;
}
