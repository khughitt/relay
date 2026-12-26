#!/usr/bin/env node
// @ts-check
// The gap report: everything between each given hook binding and admission, by the rules that admit it
// (src/install/qualification.js routeGaps), and whether the contract probe can run the binding. Read-only: it runs
// no harness, times nothing and admits nothing.
//
//   node gaps.mjs < REQUEST.json > REPORT.json      exit 0 with a report, gaps included; 1 with an error on stderr
//
//   request: { harness, platform, version, record: TEXT, observations: FILE|null,
//     bindings: [{ event, matcher: TEXT|null, relayCommit, configDigest, routes: [{ event, role, outerMs }] }] }
//   report: { bindings: [{ event, matcher, probe: TEXT|null,
//     modes: { interactive|print: [{ event, role, outerMs, gaps, cases, warnings }] } }] }
//
// `record` is a HookQualification document's text. It is merged with the shared observations file, when one is
// named (an absent file adds nothing), and this host's contract store, as admission merges them. `probe` is null when the
// contract probe can run the binding, else why it cannot. `routes` are the ones the binding's own relay installs.
//
// This entry loads what needs the checkout's packages only after checking they are there, as contract.mjs does.
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { missingDependencies } from './contract/dependencies.mjs';

const SELF = fileURLToPath(import.meta.url);
const CHECKOUT = join(dirname(SELF), '../..');
const MODES = ['interactive', 'print'];

/** @param {unknown} ok @param {string} message @returns {asserts ok} */
function requireThat(ok, message) { if (!ok) throw new Error(message); }

/** @param {any} request */
async function report(request) {
  const { QUALIFICATION_ROLES, compareVersions, mergeQualification, parseQualification, routeGaps } = await import('../../src/install/qualification.js');
  const { readContractObservations, readSharedObservations, storePath } = await import('../../src/qualification/index.js');
  const { bindingsFor } = await import('../../src/install/hooks.js');
  const { probeRefusal } = await import('./hook-settings.mjs');
  const { harness, platform, version, record, observations, bindings } = request ?? {};
  for (const [name, value] of Object.entries({ harness, platform, version, record })) requireThat(typeof value === 'string' && value, `the request needs ${name}`);
  requireThat(observations === null || typeof observations === 'string', 'the request needs observations, a file or null');
  requireThat(Array.isArray(bindings), 'the request needs a list of bindings');
  compareVersions(version, version);
  const qualification = parseQualification(record);
  requireThat(qualification.harness === harness, `the record is for ${qualification.harness}, not ${harness}`);
  const merged = mergeQualification(qualification, [...observations === null ? [] : await readSharedObservations(observations, harness),
    ...await readContractObservations(storePath(harness), harness)]);
  return { bindings: bindings.map(({ event, matcher, relayCommit, configDigest, routes }) => {
    requireThat(typeof event === 'string' && (matcher === null || typeof matcher === 'string'), 'each binding needs its event and its matcher, or null for none');
    for (const [name, value] of Object.entries({ relayCommit, configDigest })) requireThat(typeof value === 'string' && value, `the ${event} binding needs ${name}`);
    requireThat(Array.isArray(routes) && routes.length > 0, `the ${event} binding needs its routes (at least one)`);
    for (const route of routes) {
      requireThat(route?.event === event && QUALIFICATION_ROLES.includes(route.role) && Number.isInteger(route.outerMs),
        `the ${event} binding needs each route's event (its own), role (${QUALIFICATION_ROLES.join(', ')}) and outerMs, not ${JSON.stringify(route)}`);
    }
    const inMode = (/** @type {string} */ mode) => routes.map((/** @type {any} */ { event: name, role, outerMs }) => {
      const { gaps, cases, warnings } = routeGaps(merged, { event: name, role, outerMs }, { harness, version, mode, platform, relayCommit, configDigest });
      return { event: name, role, outerMs, gaps, cases, warnings };
    });
    return { event, matcher, probe: probeRefusal({ harness, event, matcher, candidate: { selectBindings: bindingsFor } }),
      modes: Object.fromEntries(MODES.map((mode) => [mode, inMode(mode)])) };
  }) };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SELF)) {
  try {
    const missing = missingDependencies(CHECKOUT);
    requireThat(missing.length === 0, `the checkout ${CHECKOUT} lacks its runtime dependencies (${missing.join(', ')}); run \`just setup\` in it`);
    process.stdout.write(`${JSON.stringify(await report(JSON.parse(readFileSync(0, 'utf8'))))}\n`);
  } catch (error) {
    process.stderr.write(`gaps.mjs: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  }
}
