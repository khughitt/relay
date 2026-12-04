// The committed route-status record: every record is a valid schema-2 qualification, its
// historical verdicts hold through the API for the recorded target, and docs/adapters.md shows it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateSubscribers } from '../../../src/subscribers.js';
import { selectBindings } from '../../../src/install/hooks.js';
import { qualifyInstall } from '../../../src/install/qualification.js';
import { renderRouteStatus, routeStatusRecords, withRouteStatus } from '../../../scripts/hook-qualification/route-status.mjs';
import { subscriberConfig } from '../../fixtures/relay-state.js';

const records = routeStatusRecords(JSON.parse(readFileSync(new URL('../../../docs/evidence/hook-transport/route-status.json', import.meta.url), 'utf8')));
const claude = records.find((record) => record.harness === 'claude-code');
// relay-83c40a's measured identity: relay v0.5.0 and the deployed subscriber config it timed.
const RELAY = '1f1c28da62e7867caf3acaddf16ba13079a37e85';
const CONFIG = '8b6b51ee070ed5c21e89be454a741516d2a75bc3db3a6104543d4f3960fb99c2';
const SIX = ['UserPromptSubmit', 'PreToolUse', 'Notification:idle_prompt', 'Notification:permission_prompt', 'StopFailure', 'SessionEnd'];
const familiar = validateSubscribers(subscriberConfig([{ name: 'familiar', role: 'observer', registry: 'occurrence', harnesses: ['claude-code'],
  kinds: ['prompt', 'before-tool', 'needs-input', 'needs-approval', 'turn-error', 'session-end'], argv: ['familiar'], timeoutMs: 1000 }]));

/** The verdict for one route at Claude Code 2.1.335 in this mode: 'admitted' or the refusal text. @param {string} event @param {string} mode */
function verdict(event, mode) {
  try {
    const plan = qualifyInstall({ harness: 'claude-code', subscribers: familiar, bindings: selectBindings('claude-code', [event]), qualification: claude ?? null,
      target: { harness: 'claude-code', version: '2.1.335', mode, platform: 'linux', relayCommit: RELAY, configDigest: CONFIG } });
    assert.deepEqual(plan.routes.map((route) => route.role), ['observer']);
    assert.deepEqual(plan.warnings, [], 'observed at 2.1.335, nothing carried');
    return 'admitted';
  } catch (error) {
    if (/** @type {any} */ (error).code !== 'UNQUALIFIED_ROUTE') throw error;
    return /** @type {Error} */ (error).message;
  }
}

test('every route-status record is a valid schema-2 qualification, one per harness', () => {
  assert.deepEqual(records.map((record) => record.harness), ['claude-code', 'codex', 'agy']);
});

test('relay-83c40a\'s six routes: interactive admits five and refuses PreToolUse for its uncovered AskUserQuestion case', () => {
  for (const event of SIX.filter((e) => e !== 'PreToolUse')) assert.equal(verdict(event, 'interactive'), 'admitted', event);
  assert.match(verdict('PreToolUse', 'interactive'), /latency covers cases \[other\], not AskUserQuestion/);
});

test('relay-83c40a\'s six routes in print mode: the Notification cases are not-applicable, the unprobed cells refuse as unknown', () => {
  for (const event of ['Notification:idle_prompt', 'Notification:permission_prompt']) assert.equal(verdict(event, 'print'), 'admitted', event);
  for (const event of ['UserPromptSubmit', 'StopFailure', 'SessionEnd']) assert.match(verdict(event, 'print'), /nativeReply is unknown at 2\.1\.335 print: owner relay-81fdf1/, event);
  assert.match(verdict('PreToolUse', 'print'), /decode is unknown at 2\.1\.335 print: owner relay-81fdf1/);
});

test('the historical rows keep their measured commit: another relay commit or config finds no build result', () => {
  assert.throws(() => qualifyInstall({ harness: 'claude-code', subscribers: familiar, bindings: selectBindings('claude-code', ['UserPromptSubmit']), qualification: claude ?? null,
    target: { harness: 'claude-code', version: '2.1.335', mode: 'interactive', platform: 'linux', relayCommit: 'c'.repeat(40), configDigest: CONFIG } }),
  { code: 'UNQUALIFIED_ROUTE', message: /no build result at the installation's relayCommit/ });
});

test('docs/adapters.md shows the route-status tables generated from the record', () => {
  const doc = readFileSync(new URL('../../../docs/adapters.md', import.meta.url), 'utf8');
  assert.equal(withRouteStatus(doc, renderRouteStatus(records)), doc, 'run node scripts/hook-qualification/route-status.mjs write');
});
