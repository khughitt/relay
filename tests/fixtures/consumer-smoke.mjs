// The installed-package smoke. Copy it into a consumer directory whose node_modules/relay is the
// package under test and run it there: run in place, 'relay' would resolve to this checkout.
// The caller supplies RELAY_STATE_DIR (absent or 0700) and XDG_CONFIG_HOME in scratch space.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as relay from 'relay';
import * as piExtension from 'relay/pi';
import * as qualification from 'relay/qualification';
import * as contractStore from 'relay/qualification/store';
import * as inboxClient from 'relay/inbox-client';

const EXPORTS = ['STATES', 'paths', 'adapterFor', 'normalizeEvent', 'normalizeHookEvent', 'registryEventFor', 'projectEnvelope', 'readNativeInput', 'createProcessOps', 'readSnapshot', 'readSnapshotFor', 'listAgents',
  'applyEvent', 'reapRegistry', 'CONTEXT_LIMIT', 'parseReply', 'parseNoticeReply', 'combineContext', 'validateSubscribers', 'loadSubscribers', 'matchSubscribers', 'budgetFor',
  'checkBudget', 'dispatchHook', 'reconcile', 'withLock', 'validateHandle', 'parsePayload', 'whoami'].sort();
assert.deepEqual(Object.keys(relay).sort(), EXPORTS);
const packageRoot = new URL('../', import.meta.resolve('relay'));
const messageSchema = JSON.parse(await readFile(new URL('schemas/interaction/message.schema.json', packageRoot), 'utf8'));
assert.equal(messageSchema.$schema, 'https://json-schema.org/draft/2020-12/schema');
assert.equal(import.meta.resolve('relay/schemas/interaction/message.schema.json'), new URL('schemas/interaction/message.schema.json', packageRoot).href);
for (const docPath of [
  'docs/api.md',
  'docs/registry.md',
  'docs/adapters.md',
  'docs/questions.md',
  'docs/holds.md',
  'docs/runbooks/inbox-service.md',
  'docs/runbooks/registry-lock-repair.md',
  'docs/evidence/codex-question-0.166.0.json',
]) {
  assert.ok((await readFile(new URL(docPath, packageRoot), 'utf8')).length > 0, docPath);
}
assert.deepEqual(Object.keys(piExtension), ['bind']); assert.equal(typeof piExtension.bind, 'function');
await assert.rejects(import('relay/opencode'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
const corpus = JSON.parse(await readFile(new URL(import.meta.resolve('relay/fixtures/handles.json')), 'utf8'));
assert.equal(corpus.schema, 1); assert.ok(corpus.starts.some(c => c.expected === '9007199254740993'));
const chains = JSON.parse(await readFile(new URL(import.meta.resolve('relay/fixtures/ancestry.json')), 'utf8'));
assert.equal(chains.schema, 1); assert.ok(chains.chains.some(c => c.name === 'background-under-systemd'));
const identities = JSON.parse(await readFile(new URL(import.meta.resolve('relay/fixtures/whoami.json')), 'utf8'));
assert.ok(Array.isArray(identities)); assert.ok(identities.some(item => item.expect?.status === 'resolved'));
// The HookQualification validator and its fixture contract, for a settings generator outside relay.
assert.deepEqual(Object.keys(qualification).sort(), ['BUILD_CHECKS', 'BUILD_STATUSES', 'CONTRACT_CHECKS', 'CONTRACT_STATUSES', 'QUALIFICATION_CHECKS', 'QUALIFICATION_ROLES',
  'applicableChecks', 'compareVersions', 'mergeQualification', 'parseContractBlock', 'parseQualification', 'qualifyBinding', 'qualifyInstall', 'qualifyRoutes', 'requiredRoutes', 'routeGaps', 'validateQualification']);
const contract = qualification.parseQualification(await readFile(new URL(import.meta.resolve('relay/fixtures/hook-qualification.json')), 'utf8'));
assert.equal(contract.schema, 2); assert.ok(contract.build.length > 0 && contract.contract.length > 0);
// The host contract store's reader, for hq's per-mode admission check.
assert.deepEqual(Object.keys(contractStore).sort(), ['DECLARATION', 'appendObservation', 'promoteObservations', 'readContractObservations', 'readSharedObservations', 'readStore', 'readWriterDeclaration', 'recordCutovers', 'storePath', 'updateStore', 'validateStore']);
assert.deepEqual(await contractStore.readContractObservations(contractStore.storePath('claude-code'), 'claude-code'), []);
assert.deepEqual(await contractStore.readSharedObservations(join(process.env.HOME ?? '/nonexistent', 'absent.observations.json'), 'claude-code'), [], 'an absent shared observations file reads empty');
assert.deepEqual(await relay.listAgents(), { snapshot: null, liveness: {} });

const bin = fileURLToPath(new URL('node_modules/.bin/relay', import.meta.url));
const cliEnv = { PATH: process.env.PATH, HOME: process.env.HOME, RELAY_STATE_DIR: process.env.RELAY_STATE_DIR,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const cli = (args) => execFileSync(bin, args, { env: cliEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
assert.equal(cli(['list', '--json']), '{"snapshot":null,"liveness":{}}\n');
assert.match(cli(['--help']), /^Usage: relay /);

// The install path is the one that loads relay's runtime dependency. Plan mode writes nothing.
const scratch = mkdtempSync(join(tmpdir(), 'relay-smoke-'));
try {
  const subscribers = join(scratch, 'subscribers.json'), hooks = join(scratch, 'hooks.json');
  writeFileSync(subscribers, '{"schema":3,"searchPath":[],"subscribers":[]}\n', { mode: 0o600 });
  writeFileSync(hooks, '{"hooks":{}}\n');
  // Without route qualification the planner refuses; a tarball install records no commit to bind one to.
  assert.throws(() => cli(['install', '--harness', 'codex', '--subscribers', subscribers, '--target', hooks]), (error) => /UNQUALIFIED_ROUTE: .*--qualification/.test(error.stderr));
  assert.equal(cli(['pairs', '--harness', 'codex', '--target', hooks]), '[]\n');
  assert.equal(readFileSync(hooks, 'utf8'), '{"hooks":{}}\n');
} finally { rmSync(scratch, { recursive: true, force: true }); }

// The public inbox client against the installed service, which starts from a state directory alone:
// none of its HTTP settings is in this environment.
assert.deepEqual(Object.keys(inboxClient).sort(), ['INBOX_PROTOCOLS', 'connectInbox', 'replyMessage']);
const installed = JSON.parse(await readFile(new URL('package.json', packageRoot), 'utf8'));
const serviceRoot = mkdtempSync(join(tmpdir(), 'relay-smoke-'));
const serviceEnv = { PATH: process.env.PATH, HOME: serviceRoot, RELAY_STATE_DIR: join(serviceRoot, 'state') };
const service = spawn(process.execPath, [fileURLToPath(new URL('node_modules/relay/bin/relay.js', import.meta.url)), 'serve'],
  { env: serviceEnv, stdio: ['ignore', 'ignore', 'pipe'] });
// The caller stops an overdue smoke with SIGTERM, which must not leave the service running.
process.on('exit', () => service.kill('SIGKILL'));
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => process.exit(1));
const serviceExit = once(service, 'exit');
let serviceLog = '';
service.stderr.on('data', (chunk) => { serviceLog += chunk; });
try {
  const deadline = performance.now() + 5000;
  let inbox;
  while (!inbox) {
    try { inbox = await inboxClient.connectInbox({ env: serviceEnv }); }
    catch (error) {
      if (error.code !== 'SERVE_UNAVAILABLE' || performance.now() > deadline) throw new Error(`no inbox connection: ${error.code}; service: ${serviceLog}`, { cause: error });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  assert.deepEqual([inbox.protocol, inbox.schema, inbox.relay], [1, 1, installed.version]);
  const listed = await inbox.list(), presence = await inbox.presence();
  assert.deepEqual([listed.ok, listed.entries], [true, []]);
  assert.deepEqual([presence.ok, presence.presence.mode], [true, 'here']);
  inbox.close();
  await inbox.closed;
  service.kill('SIGTERM');
  assert.deepEqual(await serviceExit, [0, null], serviceLog);
} finally {
  if (service.exitCode === null && service.signalCode === null) { service.kill('SIGKILL'); await serviceExit; }
  rmSync(serviceRoot, { recursive: true, force: true });
}
console.log('installed package verified');
