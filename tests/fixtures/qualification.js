// Builds schema-2 HookQualification documents for tests: one build entry and one contract block,
// every check a route requires passed with evidence, and every check its role/event rule exempts
// not-applicable.
import { applicableChecks, BUILD_CHECKS, CONTRACT_CHECKS, requiredRoutes } from '../../src/install/qualification.js';
import { bindingsFor } from '../../src/install/hooks.js';

export const COMMIT = 'a'.repeat(40);
export const DIGEST = 'b'.repeat(64);
export const AT = '2026-12-01T00:00:00Z';

/** @param {string} harness @param {{event: string, role: string, outerMs?: number}} route */
export function buildChecks(harness, route) {
  const required = applicableChecks(harness, route), budget = Math.min(20000, route.outerMs ?? 20000);
  return Object.fromEntries(BUILD_CHECKS.map((check) => [check, !required.includes(check) ? { status: 'not-applicable', evidence: [] }
    : check === 'latency' ? { status: 'passed', evidence: [`host=host-a outerMs=${budget} ${route.event} p95 within bound at ${COMMIT}`] }
      : { status: 'passed', evidence: [`fixture ${check} ${harness} ${route.event} at ${COMMIT}`] }]));
}

/** @param {string} harness @param {{event: string, role: string}} route @param {string} [at] */
export function contractChecks(harness, route, at = AT) {
  const required = applicableChecks(harness, route);
  return Object.fromEntries(CONTRACT_CHECKS.map((check) => [check, !required.includes(check) ? { status: 'not-applicable', at, evidence: [] }
    : { status: 'passed', at, evidence: [`probe ${check} ${harness} ${route.event} at ${at}`] }]));
}

/**
 * @typedef {{event: string, role: string, outerMs: number, contextLimit?: number, cases?: string[]}} RouteSpec
 * @param {{harness: string, version: string, sessionMode?: string, platform?: string, relayCommit?: string, configDigest?: string, at?: string, routes: RouteSpec[]}} options
 */
export function qualificationFor({ harness, version, sessionMode = 'interactive', platform = process.platform, relayCommit = COMMIT, configDigest = DIGEST, at = AT, routes }) {
  return { schema: 2, harness,
    build: [{ relayCommit, configDigest, platform,
      routes: routes.map(({ event, role, outerMs, cases = ['all'] }) => ({ event, role, outerMs, cases, ...buildChecks(harness, { event, role, outerMs }) })) }],
    contract: [contractBlock({ harness, version, sessionMode, platform, relayCommit, at, routes })] };
}

/** One contract block for these routes, every applicable cell passed at `at`.
 * @param {{harness: string, version: string, sessionMode?: string, platform?: string, relayCommit?: string, at?: string, routes: RouteSpec[]}} options */
export function contractBlock({ harness, version, sessionMode = 'interactive', platform = process.platform, relayCommit = COMMIT, at = AT, routes }) {
  return { version, sessionMode, platform, relayCommit,
    routes: routes.map(({ event, role, contextLimit, cases = ['all'] }) => ({ event, role, cases, contextLimit: contextLimit ?? null, ...contractChecks(harness, { event, role }, at) })) };
}

/** Registry-only routes (no subscribers match) for every binding given. @param {{event: string, outerMs: number}[]} bindings */
export const registryRoutes = (bindings) => bindings.map(({ event, outerMs }) => ({ event, role: 'registry', outerMs }));

export const VERSIONS = Object.freeze({ 'claude-code': '2.1.296', codex: '0.167.2' });
/**
 * A passing qualification and its matching installation identity for the routes these bindings
 * install with these subscribers (a guard or notice row carries relay's own context limit).
 * @param {string} harness @param {any} subscribers @param {{bindings?: any[], version?: string, configDigest?: string}} [options]
 */
export function qualifiedInstall(harness, subscribers, { bindings = bindingsFor(harness), version = VERSIONS[harness], configDigest = DIGEST } = {}) {
  const routes = requiredRoutes({ harness, subscribers, bindings }).map((route) => (route.role === 'guard' || route.role === 'notice' ? { ...route, contextLimit: 10000 } : route));
  return { qualification: qualificationFor({ harness, version, configDigest, routes }),
    identity: { harness, version, mode: 'interactive', platform: process.platform, relayCommit: COMMIT, configDigest } };
}
