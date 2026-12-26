// The gap report hq's planning reads: every missing proof per binding and session mode, by admission's own rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMIT, DIGEST, contractBlock, qualificationFor } from '../../fixtures/qualification.js';

const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const VERSION = '2.1.322';
const START = { event: 'SessionStart', role: 'notice', outerMs: 600000, contextLimit: 10000, cases: ['startup', 'resume'] };
const STOP = { event: 'Stop', role: 'guard', outerMs: 600000, contextLimit: 10000 };
const named = ({ event, role, outerMs }) => ({ event, role, outerMs });
const binding = (route, over = {}) => ({ event: route.event, matcher: null, relayCommit: COMMIT, configDigest: DIGEST, routes: [named(route)], ...over });
const payload = (over = {}) => ({ harness: 'claude-code', platform: 'linux', version: VERSION, observations: null,
  record: JSON.stringify(qualificationFor({ harness: 'claude-code', version: VERSION, platform: 'linux', routes: [START, STOP] })),
  bindings: [binding(START, { matcher: 'startup|resume' }), binding(STOP)], ...over });

function report(t, input, script = join(root, 'scripts/hook-qualification/gaps.mjs')) {
  const home = mkdtempSync(join(tmpdir(), 'relay-gaps-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [script], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, RELAY_STATE_DIR: join(home, 'state') } });
  return { ...run, home, value: run.status === 0 ? JSON.parse(run.stdout) : null };
}

test('gaps.mjs reports each mode of each binding and exits 0 with gaps present', (t) => {
  const run = report(t, payload());
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.value.bindings.map(({ event, matcher, probe }) => ({ event, matcher, probe })),
    [{ event: 'SessionStart', matcher: 'startup|resume', probe: null }, { event: 'Stop', matcher: null, probe: null }]);
  for (const { modes } of run.value.bindings) assert.deepEqual(Object.keys(modes), ['interactive', 'print']);
  const [start, stop] = run.value.bindings;
  assert.deepEqual(start.modes.interactive, [{ ...named(START), gaps: [], cases: ['startup', 'resume'], warnings: [] }]);
  // The record observed interactive mode only, so every contract check is a gap in print mode.
  assert.deepEqual(start.modes.print[0].gaps.map((gap) => [gap.check, gap.code]),
    ['selection', 'decode', 'nativeReply', 'liveDelivery', 'outerFailure'].map((check) => [check, 'missing']));
  assert.ok(stop.modes.print[0].gaps.some((gap) => gap.check === 'retryFlag'));
});

test('gaps.mjs lists an unmeasured candidate\'s harness gaps beside its missing build entry, with the probe\'s refusal', (t) => {
  // Break caught: the round trip this report exists to end, where the build entry hid the missing proof behind it.
  const run = report(t, payload({ bindings: [binding(START, { matcher: 'startup|resume|clear|compact', configDigest: 'c'.repeat(64) }),
    { event: 'PostModelSwitch', matcher: null, relayCommit: COMMIT, configDigest: DIGEST, routes: [{ event: 'PostModelSwitch', role: 'registry', outerMs: 60000 }] }] }));
  assert.equal(run.status, 0, run.stderr);
  const [start, model] = run.value.bindings;
  assert.match(start.probe, /SessionStart relay matcher "startup\|resume\|clear\|compact" is unsupported/);
  assert.deepEqual(start.modes.interactive[0].gaps.map((gap) => gap.check), ['failure', 'cleanup', 'latency', 'policyEquivalence']);
  assert.match(model.probe, /runs no claude-code PostModelSwitch binding/);
  assert.deepEqual(model.modes.interactive[0].gaps.map((gap) => gap.check), ['selection', 'decode', 'nativeReply', 'liveDelivery', 'outerFailure', 'failure', 'latency']);
});

test('gaps.mjs reads the shared observations file, and names carried checks as warnings', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-gaps-shared-')), file = join(dir, 'claude-code.observations.json');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const block = contractBlock({ harness: 'claude-code', version: VERSION, platform: 'linux', sessionMode: 'print', routes: [START] });
  writeFileSync(file, JSON.stringify({ schema: 1, harness: 'claude-code', observations: [{ attempt: 'a1', at: '2026-12-01T00:00:00Z', block }] }));
  const run = report(t, payload({ observations: file, version: '2.1.400', bindings: [binding(START, { matcher: 'startup|resume' })] }));
  assert.equal(run.status, 0, run.stderr);
  for (const mode of ['interactive', 'print']) {
    const [route] = run.value.bindings[0].modes[mode];
    assert.deepEqual(route.gaps, [], mode);
    assert.equal(route.warnings.length, 1, mode);
    assert.match(route.warnings[0], /carried evidence: selection from 2\.1\.322/);
  }
});

test('gaps.mjs refuses a record it cannot parse with exit 1', (t) => {
  for (const [record, message] of [['{', /not JSON/], [JSON.stringify({ schema: 1 }), /schema 1 is no longer read/]]) {
    const run = report(t, payload({ record }));
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, message);
  }
});

test('gaps.mjs refuses an input it would otherwise report on emptily or wrongly', (t) => {
  for (const [name, input, message] of [
    ['not JSON', '{', /JSON/],
    ['no bindings', payload({ bindings: undefined }), /bindings/],
    ['another harness', payload({ harness: 'codex', bindings: [] }), /record is for claude-code, not codex/],
    ['a version with no order', payload({ version: '2.1.x', record: JSON.stringify({ schema: 2, harness: 'claude-code', build: [], contract: [] }) }), /not a dotted decimal version/],
    ['an unknown role', payload({ bindings: [binding({ ...STOP, role: 'gaurd' })] }), /gaurd/],
    ['no routes', payload({ bindings: [{ ...binding(STOP), routes: [] }] }), /Stop binding needs its routes/],
    ['a route of another event', payload({ bindings: [{ ...binding(STOP), routes: [START] }] }), /Stop binding needs each route's event/],
    ['no budget', payload({ bindings: [binding({ ...STOP, outerMs: undefined })] }), /outerMs/],
  ]) {
    const run = report(t, input);
    assert.equal(run.status, 1, name);
    assert.equal(run.stdout, '', name);
    assert.match(run.stderr, message, name);
  }
});

test('gaps.mjs names the missing dependencies of a checkout that was not set up', (t) => {
  // Break caught: hq would relay a bare module resolution stack as the reason the report could not be made.
  const checkout = mkdtempSync(join(tmpdir(), 'relay-gaps-export-'));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  mkdirSync(join(checkout, 'scripts'));
  for (const path of ['package.json', 'src', 'scripts/hook-qualification']) cpSync(join(root, path), join(checkout, path), { recursive: true });
  const run = report(t, payload(), join(checkout, 'scripts/hook-qualification/gaps.mjs'));
  assert.equal(run.status, 1);
  assert.match(run.stderr, /lacks its runtime dependencies \(jsonc-parser\); run `just setup` in it/);
});
