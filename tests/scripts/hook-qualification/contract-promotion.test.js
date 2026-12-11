// Design revision 9 in the contract probe: the declared probing host promotes its store into the shared
// observations file on every pass, a failed promotion keeps an alarm active, an alarm naming a settings file other
// hosts read clears only on the hook-table scan while its version is installed (and on its own once another
// installed version's probe records the check), and a checkout missing its dependencies refuses before any
// attempt is counted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSharedObservations, readStore, storePath, updateStore } from '../../../src/qualification/index.js';
import { bindingsFor } from '../../../src/install/hooks.js';
import { contractBlock } from '../../../scripts/hook-qualification/contract/cells.mjs';
import { absentIn, routesFor } from '../../../scripts/hook-qualification/contract/probe.mjs';
import { runAttempt } from '../../../scripts/hook-qualification/contract/attempt.mjs';
import { recoverAlarm, watchPass } from '../../../scripts/hook-qualification/contract/watch.mjs';
import { missingDependencies } from '../../../scripts/hook-qualification/contract/dependencies.mjs';
import { driftId } from '../../../scripts/hook-qualification/contract/alarms.mjs';
import * as claude from '../../../scripts/hook-qualification/probes/claude.mjs';
import { fixtureHost } from '../../fixtures/contract-host.js';
import { relayHook } from '../../fixtures/six-routes.mjs';

const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const VERSION = '2.1.336';
const scratch = (t) => { const dir = mkdtempSync(join(tmpdir(), 'relay-promote-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const passed = (name) => ({ name, status: 'passed', detail: `${name} detail` });
const ok = [passed('probe-record'), passed('relay-clean'), passed('cleanup')];

/** A print-mode block whose StopFailure decode drifted and every other probed cell passed. */
function block(version = VERSION, at = '2026-12-04T10:05:00.000Z') {
  const probes = {
    delivery: { passed: true, findings: { SessionStartContext: { size: 10000, outcome: 'intact' }, UserPromptSubmitContext: { size: 10000, outcome: 'intact' },
      observed: { seen: Object.values(claude.KINDS), missing: [] } }, checks: [...ok] },
    'stop-retry': { passed: true, findings: {}, checks: [...ok, passed('retry Stop'), passed('model requests')] },
    'outer-timeout': { error: 'timed out waiting for turn done' },
    'outer-kill': { error: 'timed out waiting for turn done' },
  };
  return contractBlock({ harness: 'claude-code', version, mode: 'print', platform: process.platform, relayCommit: 'c'.repeat(40), at, note: 'fixture run',
    routes: routesFor('claude-code', claude, bindingsFor('claude-code')), label: 'contract probe fixture', probes,
    selection: (event) => ({ finding: { status: 'passed', evidence: [`${event} PASS`] }, cases: ['all'] }),
    decode: (event) => event === 'StopFailure' ? { status: 'drift', evidence: ['decoded.facts.error: live object, timed string'] } : { status: 'passed', evidence: [`${event} decoded`] },
    notApplicable: (event) => absentIn('claude-code', 'print', event) });
}

const detectAt = (version) => () => [{ harness: 'claude-code', binary: '/usr/bin/true', version }];
const refuse = () => ({ ok: false, cause: 'tmux is not on PATH', established: true });
const declare = (dir, host) => writeFileSync(join(dir, 'probing-hosts.json'), JSON.stringify({ schema: 1, writers: [{ harness: 'claude-code', platform: process.platform, host }] }));

/** A shared directory with its declaration and a fixture host promoting claude-code into it. */
function promoting(t, { hostname = 'host-a', declared = 'host-a' } = {}) {
  const dir = scratch(t), shared = join(dir, 'shared'), blockFile = join(dir, 'block.json');
  mkdirSync(shared);
  declare(shared, declared);
  writeFileSync(blockFile, JSON.stringify(block()));
  const target = join(shared, 'claude-code.observations.json');
  const fixture = fixtureHost({ root: dir, hostname, promoteTo: { 'claude-code': target }, behaviour: { args: ['block', blockFile] }, settings: [join(dir, 'absent.json')] });
  const pass = async (n, preflight = ({ mode }) => (mode === 'print' ? { ok: true } : refuse())) => {
    fixture.clock.now = new Date(Date.parse('2026-12-04T10:00:00Z') + n * 3600000);
    return watchPass(fixture.host, { detect: detectAt(VERSION), preflight });
  };
  return { dir, shared, target, fixture, pass };
}

test('a completed attempt is promoted, and every pass re-promotes what the shared file lacks', async (t) => {
  const { target, fixture, pass } = promoting(t);
  await pass(0);
  assert.equal(fixture.launches.length, 1);
  const store = await readStore(storePath('claude-code', fixture.env), 'claude-code');
  assert.equal(store.observations.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')).observations, store.observations, 'copied whole');
  unlinkSync(target);
  await pass(1, refuse);
  assert.equal(fixture.launches.length, 1, 'nothing more is launched');
  assert.equal((await readSharedObservations(target, 'claude-code')).length, 1, 'the pass promoted the observation the file lacked');
  assert.ok(fixture.logs.some((line) => /promoted 1 claude-code observation/.test(line)), fixture.logs.join('\n'));
});

test('a refused promotion raises an alarm that stays active and records in this host\'s store only; a later success clears it', async (t) => {
  const { shared, target, fixture, pass } = promoting(t, { declared: 'host-b' });
  await pass(0);
  const store = await readStore(storePath('claude-code', fixture.env), 'claude-code');
  assert.equal(store.observations.length, 1, 'the observation is recorded in this host\'s store');
  assert.equal(existsSync(target), false, 'and nothing reaches the shared file');
  const alarm = store.alarms.find((entry) => entry.id === 'promote-failed-claude-code');
  assert.equal(alarm.cleared, null);
  assert.match(alarm.text, /NOT_DECLARED_WRITER.*host-b/);
  const first = fixture.notices.filter((entry) => entry.id === alarm.id).length;
  assert.equal(first, 1, 'notified once when raised');
  await pass(1, refuse);
  assert.equal(fixture.notices.filter((entry) => entry.id === alarm.id).length, 1, 'not shown again within the day');
  assert.equal(fixture.logs.filter((line) => line === alarm.text).length, 2, 'logged again on the next pass');
  declare(shared, 'host-a');
  await pass(2, refuse);
  const cleared = (await readStore(storePath('claude-code', fixture.env), 'claude-code')).alarms.find((entry) => entry.id === alarm.id);
  assert.match(cleared.cleared.reason, /promoted/);
  assert.equal(fixture.notices.filter((entry) => entry.id === alarm.id).length, 1, 'not raised again once promotion succeeds');
  assert.equal(fixture.logs.filter((line) => line === alarm.text).length, 2, 'nor logged');
  assert.equal((await readSharedObservations(target, 'claude-code')).length, 1);
  const refused = await recoverAlarm(fixture.host, { id: alarm.id, detect: detectAt(VERSION) });
  assert.equal(refused.recovered, false);
});

const at = '2026-12-05T10:00:00.000Z';

/**
 * A drift alarm on StopFailure decode at 2.1.336 that names a settings file outside the host's home, with a
 * second observation added to the store (with, when `alarmed`, that version's own active drift alarm on the
 * route); `check` reads its recovery by a pass or by `recovered` at `installed`.
 * @param {string} entry @param {{version: string, decode: any, alarmed?: boolean}} added
 */
async function sharedAlarm(t, entry, added) {
  const dir = scratch(t), home = join(dir, 'home'), synced = join(dir, 'synced'), blockFile = join(dir, 'block.json');
  mkdirSync(home); mkdirSync(synced);
  const settings = join(synced, 'settings.json');
  writeFileSync(blockFile, JSON.stringify(block()));
  writeFileSync(settings, JSON.stringify({ hooks: { StopFailure: [{ hooks: [{ type: 'command', command: relayHook('StopFailure') }] }] } }));
  const fixture = fixtureHost({ root: dir, home, behaviour: { args: ['block', blockFile] }, settings: [settings] });
  await runAttempt(fixture.host, { harness: 'claude-code', version: VERSION, mode: 'print', binary: '/usr/bin/true', by: 'watch', preflight: { ok: true } });
  const id = fixture.notices.find((alarm) => alarm.event === 'StopFailure' && alarm.check === 'decode').id;
  const other = block(added.version, '2026-12-05T10:00:00.000Z');
  other.routes.find((route) => route.event === 'StopFailure').decode = added.decode;
  const fields = { harness: 'claude-code', version: added.version, mode: 'print', event: 'StopFailure', role: 'observer', check: 'decode' };
  const own = { id: driftId(fields), kind: 'drift', ...fields, evidence: ['still drifts'], attempt: 'other-attempt', files: [settings], raised: at, lastRaised: at, cleared: null, text: 'own alarm' };
  await updateStore(storePath('claude-code', fixture.env), 'claude-code', (store) => ({ ...store, observations: [...store.observations, { attempt: 'other-attempt', at: '2026-12-05T10:00:00Z', block: other }],
    alarms: added.alarmed ? [...store.alarms, own] : store.alarms }));
  const check = async (installed) => {
    if (entry === 'recovered') return recoverAlarm(fixture.host, { id, detect: detectAt(installed) });
    fixture.clock.now = new Date('2026-12-05T11:00:00Z');
    await watchPass(fixture.host, { detect: detectAt(installed), preflight: refuse });
    const alarm = (await readStore(storePath('claude-code', fixture.env), 'claude-code')).alarms.find((a) => a.id === id);
    return { recovered: alarm.cleared !== null, reason: alarm.cleared?.reason ?? alarm.text };
  };
  return { settings, check };
}

for (const entry of ['watch', 'recovered']) {
  test(`${entry}: an alarm at the installed version naming a settings file outside this host's home clears only on the hook-table scan`, async (t) => {
    // A later probe of the same version observed the check passed: other hosts read the shared file, so it does not clear.
    const { settings, check } = await sharedAlarm(t, entry, { version: VERSION, decode: { status: 'passed', at, evidence: ['decoded'] } });
    const held = await check(VERSION);
    assert.equal(held.recovered, false, `the installed ${VERSION} now has decode passed, but the file is shared`);
    if (entry === 'recovered') assert.match(held.reason, /outside this host's home/);
    writeFileSync(settings, JSON.stringify({ hooks: {} }));
    const cleared = await check(VERSION);
    assert.equal(cleared.recovered, true, cleared.reason);
    assert.match(cleared.reason, /no relay hook for StopFailure remains/);
  });

  for (const [status, cell, alarmed] of [['passed', { status: 'passed', at, evidence: ['decoded'] }, false],
    ['drift', { status: 'drift', at, evidence: ['still drifts'] }, true], ['not-applicable', { status: 'not-applicable', at, evidence: ['absent'] }, false]]) {
    test(`${entry}: an alarm for a version no longer installed clears once the installed version records the check ${status}, shared file or not`, async (t) => {
      // Break caught: a superseded version's alarm must not stay active forever because its settings file is shared.
      const { check } = await sharedAlarm(t, entry, { version: '2.1.337', decode: cell, alarmed });
      const cleared = await check('2.1.337');
      assert.equal(cleared.recovered, true, cleared.reason);
      assert.match(cleared.reason, new RegExp(`claude-code ${VERSION.replaceAll('.', '\\.')} is no longer installed: 2\\.1\\.337 has decode ${status}`));
    });
  }

  test(`${entry}: an alarm for a version no longer installed holds while the installed version's drift has no active alarm of its own`, async (t) => {
    // Break caught (review F1): a drift cell from the committed record, or under a cleared alarm, must not retire the only active alarm.
    const { check } = await sharedAlarm(t, entry, { version: '2.1.337', decode: { status: 'drift', at, evidence: ['still drifts'] } });
    assert.equal((await check('2.1.337')).recovered, false);
  });

  test(`${entry}: an alarm for a version no longer installed holds while the installed version's check is unknown or unprobed`, async (t) => {
    // Break caught: an inconclusive newer probe must not retire the drift install still carries.
    const { check } = await sharedAlarm(t, entry, { version: '2.1.337', decode: { status: 'unknown', at, evidence: ['not exercised'] } });
    assert.equal((await check('2.1.337')).recovered, false, 'unknown at the installed version');
    assert.equal((await check('2.1.338')).recovered, false, 'no probe of the installed version yet');
  });
}

test('a checkout missing a runtime dependency is named, with the setup command', (t) => {
  const dir = scratch(t);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { 'relay-test-absent-dependency': '1.0.0' } }));
  assert.deepEqual(missingDependencies(dir), ['relay-test-absent-dependency']);
  assert.deepEqual(missingDependencies(root), [], 'this checkout is set up');
});

test('contract.mjs refuses before any attempt is counted when the checkout lacks its dependencies', (t) => {
  const dir = scratch(t), copy = join(dir, 'relay'), state = join(dir, 'state'), bin = join(dir, 'bin');
  for (const part of ['scripts', 'src', 'package.json']) cpSync(join(root, part), join(copy, part), { recursive: true });
  mkdirSync(bin);
  const env = { PATH: bin, HOME: dir, RELAY_STATE_DIR: state };
  for (const args of [['watch', '--settings', join(dir, 'settings.json')], ['run', '--harness', 'codex', '--mode', 'interactive', '--reason', 'x', '--settings', join(dir, 'hooks.json')]]) {
    const result = spawnSync(process.execPath, [join(copy, 'scripts/hook-qualification/contract.mjs'), ...args], { encoding: 'utf8', env, timeout: 30000 });
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, /jsonc-parser.*just setup/s);
  }
  assert.equal(existsSync(state), false, 'no store, attempt or alarm was written');
});
