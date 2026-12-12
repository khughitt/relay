import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
const inputs = join(root, 'scripts/hook-qualification/codex-decode-inputs.json');
const workload = join(root, 'scripts/hook-qualification/workload.json');
const payloadBytes = JSON.parse(readFileSync(workload, 'utf8')).qualification.payloadBytes;
const set = JSON.parse(readFileSync(inputs, 'utf8'));

/** Every leaf fact of a decoded field group, with its path. @param {any} node @param {string} path @returns {[string, string][]} */
function facts(node, path) {
  if (node === null || typeof node !== 'object') return [];
  if (['valid', 'missing', 'invalid'].includes(node.status)) {
    const inner = node.status === 'valid' && node.value !== null && typeof node.value === 'object' ? facts(node.value, path) : [];
    return [[path, node.status], ...inner];
  }
  return Object.entries(node).flatMap(([key, value]) => facts(value, `${path}.${key}`));
}

test('the Codex decode-only timed inputs decode at the workload size with every field valid', (t) => {
  // Break caught: a padded field that the decoder rejects (a relative transcript_path) would leave the
  // timed input invalid where a live payload is valid, so decode could not compare that field's shape.
  const home = mkdtempSync(join(tmpdir(), 'relay-codex-inputs-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [join(root, 'scripts/hook-qualification/decode.mjs'), '--candidate', root, '--workload', workload, inputs],
    { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home } });
  assert.equal(run.status, 0, run.stderr);
  const { results } = JSON.parse(run.stdout);
  assert.deepEqual(results.map((result) => result.event), set.manifests.map((/** @type {any} */ manifest) => manifest.event));
  for (const result of results) {
    assert.equal(result.bytes, payloadBytes, `${result.event} is timed at the workload's payloadBytes`);
    const decoded = facts({ identity: result.decoded.identity, facts: result.decoded.facts, private: result.decoded.private }, result.event);
    assert.ok(decoded.length > 0);
    assert.deepEqual(decoded.filter(([, status]) => status !== 'valid'), [], `${result.event}: every decoded field is valid`);
  }
});

test('the Codex SessionStart timed input covers the decoded shape of a payload carrying permission_mode', async () => {
  // Break caught: a timed input missing a field the Codex payload carries and relay decodes (model,
  // transcript_path) would report drift on every live run.
  const { buildTimedInput } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/run.mjs')).href);
  const { coverage, decodedOf } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/decode.mjs')).href);
  const { normalizeHookEvent } = await import(pathToFileURL(join(root, 'src/adapters/hook-event.js')).href);
  const manifest = set.manifests.find((/** @type {any} */ item) => item.event === 'SessionStart');
  const built = buildTimedInput(manifest, { fixture: '/fixture', payloadBytes });
  const timed = decodedOf(normalizeHookEvent('codex', 'SessionStart', built.input, { invokingCwd: built.cwd }));
  const fixture = JSON.parse(readFileSync(join(root, 'tests/fixtures/hook-events/codex.SessionStart.input.json'), 'utf8'));
  const live = decodedOf(normalizeHookEvent('codex', 'SessionStart', JSON.stringify({ ...fixture, permission_mode: 'default' }), { invokingCwd: '/invoking' }));
  assert.deepEqual(coverage(live, timed), { problems: [], notes: [] });
});

test('the Codex decode-only set times every Codex installer binding, so the contract probe decodes each route', async () => {
  // Break caught: a route with no timed input leaves its decode cell unknown on every Codex version.
  const { bindingsFor } = await import(pathToFileURL(join(root, 'src/install/hooks.js')).href);
  assert.deepEqual(set.manifests.map((/** @type {any} */ manifest) => manifest.event).sort(), bindingsFor('codex').map((/** @type {any} */ binding) => binding.event).sort());
  for (const manifest of set.manifests) assert.equal(manifest.mode, 'interactive', manifest.event);
});

test('the latency runner refuses the decode-only set, so it never stands in for latency evidence', async () => {
  const { validateManifest } = await import(pathToFileURL(join(root, 'scripts/hook-qualification/baseline.mjs')).href);
  for (const manifest of set.manifests) assert.throws(() => validateManifest(manifest, { harness: manifest.harness, event: manifest.event }));
});
