// Proof 2 of the writer-hold plan (relay-580538 Task 4): Relay's service from this tree with HQ's
// real strong-hold guard, verifier and `hq quiesce`, and the real Tasks CLI, on a disposable host
// (tests/fixtures/writer-hold/disposable-host.js). Each writer is a session.py process in its own
// transient user scope, named as its harness, running its hooks, tools and CLI calls as its own
// children; the local user is a session.py process detached from the caller's process tree.
//
// It needs `systemd-run --user` and Python 3, and runs only when RELAY_PROOF_HQ names an HQ tree
// (tools/quiet-host-guard) and RELAY_PROOF_TASKS a tasks binary:
//
//   git -C <hq> archive <commit> | tar -x -C <hq-tree>
//   RELAY_PROOF_HQ=<hq-tree> RELAY_PROOF_HQ_REVISION=<commit> RELAY_PROOF_TASKS=$(command -v tasks) \
//     RELAY_PROOF_REPORT=<receipt.json> just test-one tests/serve/writer-hold-proof.test.js
//
// RELAY_PROOF_REPORT, when set, receives the JSON receipt: each case's row, claim and aggregate
// evidence before and after, every hold's qualification, and the gaps the run cannot close. The run
// arranges its own qualification files, so it shows the protocol, not a qualified harness. Nothing
// here is live: every state directory, registry, claim and fence is the run's own, and nothing is
// shut down.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validBroadcastObservation } from '../../src/interaction/broadcast.js';
import { applyObservation } from '../../src/serve/broadcast/evidence.js';
import { createDisposableHost } from '../fixtures/writer-hold/disposable-host.js';

const TREE = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXCHANGE = join(TREE, 'tests', 'fixtures', 'writer-hold', 'exchange.json');
const HQ_TREE = process.env.RELAY_PROOF_HQ;
const TASKS = process.env.RELAY_PROOF_TASKS;
const skip = !HQ_TREE || !TASKS ? 'set RELAY_PROOF_HQ and RELAY_PROOF_TASKS to run the joint proof' : false;
/** A read of this tree's revision, kept off the host's git configuration. */
const git = (...args) => spawnSync('git', ['-C', TREE, ...args], { encoding: 'utf8',
  env: { PATH: process.env.PATH ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).stdout.trim();
const receipt = { relay: { tree: TREE, head: git('rev-parse', 'HEAD'), dirty: git('status', '--porcelain', '--untracked-files=no') !== '' },
  hq: { tree: HQ_TREE ?? null, revision: process.env.RELAY_PROOF_HQ_REVISION ?? null }, tasks: TASKS ?? null,
  node: process.version, fixture: { path: 'tests/fixtures/writer-hold/exchange.json',
    sha256: createHash('sha256').update(readFileSync(EXCHANGE)).digest('hex') }, holds: [], cases: [], gaps: [] };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Record one transition with the evidence read before and after it. */
function record(name, before, after, detail = {}) {
  receipt.cases.push({ name, before, after, ...detail });
}

/** The parts of a Relay row a reader needs. */
const rowView = (row) => row && ({ agentId: row.agentId, source: row.source, reason: row.reason ?? null,
  milestones: ['received', 'decision', 'parked', 'quiescent', 'released'].filter((k) => row[k] !== null),
  outcome: row.observation?.outcome ?? null, invalidation: row.invalidation?.result?.reason ?? null,
  remainingHoldId: row.remainingHoldId ?? null });
const view = (status) => ({ revision: status.revision, membershipRevision: status.membershipRevision, state: status.state,
  verdict: status.verdict, gaps: status.gaps, coverageCurrent: status.coverageCurrent, coverageGaps: status.coverage?.gaps ?? null,
  lateJoiners: status.lateJoiners?.length ?? 0, acquisitionEnded: status.acquisitionEnded ?? null, acquiredAt: status.acquiredAt ?? null,
  rows: status.rows.map(rowView) });
/** The row of this writer's own incarnation (agent id and process). */
const rowOf = (status, w) => rowView(status.rows.find((r) => r.agentId === w.agentId && r.process?.pid === w.pid));

test('writer-hold joint proof on a disposable host', { skip, timeout: 1_800_000 }, async (t) => {
  const host = await createDisposableHost({ relayTree: TREE, hqTree: HQ_TREE, tasksBin: TASKS });
  let failed = true;
  /** @type {Set<string>} */ const open = new Set();
  /** @type {any[]} */ const writers = [];
  t.after(async () => {
    await host.close({ keep: failed });
    receipt.root = failed ? host.root : null;
    receipt.serveLogTail = failed ? host.serveLog().slice(-4000) : null;
    if (process.env.RELAY_PROOF_REPORT) writeFileSync(process.env.RELAY_PROOF_REPORT, `${JSON.stringify(receipt, null, 2)}\n`);
  });
  const status = async (id) => view(await host.status(id));
  /** Row, claim and aggregate evidence for a before/after record. */
  const state = async (id) => ({ ...view(await host.status(id)), claims: await claims() });
  const claims = async () => (await host.claims()).map((c) => ({ id: c.id, session: c.session ?? null, live: c.live }));
  const parks = async () => (await host.parked()).map((row) => ({ id: row.id, next: row.park?.next ?? row.step ?? row.next ?? null }));
  /** Open a strong hold as the local user through `hq quiesce request`. */
  async function request(label, { purpose = 'shared-subsystem', scope = 'records', deadline = '10m', gaps = [] } = {}) {
    const id = randomUUID();
    const out = await host.user(['hq', 'quiesce', 'request', '--id', id, '--purpose', purpose, '--scope', scope,
      '--reason', `writer-hold proof: ${label}`, '--deadline', deadline, ...gaps.flatMap((g) => ['--external-gap', g])]);
    assert.equal(out.rc, 0, `hq quiesce request: ${out.stdout}${out.stderr}`);
    open.add(id);
    receipt.holds.push({ id, label, purpose, scope, deadline, externalGaps: gaps, configuration: host.fence(id)?.configuration ?? null,
      qualification: readFileSync(host.qualification.strong, 'utf8'), rows: (await host.status(id)).rows.map((r) => r.agentId) });
    return id;
  }
  async function release(id) {
    const out = await host.user(['hq', 'quiesce', 'release', id]);
    open.delete(id);
    return out;
  }
  /** Release whatever a case left open, retire its writers and release their claims, as an operator
   * would: a claim whose session is gone stays live in Tasks, and HQ withholds park evidence from
   * every binding while an unattributable live claim exists on the host. */
  async function settle() {
    for (const id of [...open]) await release(id);
    const held = await host.claims();
    for (const w of writers) {
      for (const claim of held.filter((c) => c.session === w.session)) {
        const out = await w.run(['tasks', 'park', claim.id, 'writer-hold proof case cleanup']);
        assert.equal(out.rc, 0, out.stdout + out.stderr);
      }
    }
    if (writers.length) await retire(...writers);
    for (const claim of await host.claims()) {
      for (const argv of [['tasks', 'start', claim.id, '--force', '--reason', 'writer-hold proof cleanup of an exited session'],
        ['tasks', 'park', claim.id, 'writer-hold proof case cleanup']]) {
        const out = await host.user(argv);
        assert.equal(out.rc, 0, out.stdout + out.stderr);
      }
    }
  }
  const verify = (id) => host.user(['hq', 'quiesce', 'verify', id]);
  const task = async (title) => JSON.parse((await host.user(['tasks', 'add', title])).stdout).id;
  /** A writer's covered write to a protected file. */
  const attempt = (w, file, text) => w.tool(`echo ${text} >> ${host.target(file)}`);
  const bytes = (file) => existsSync(host.target(file)) ? readFileSync(host.target(file), 'utf8') : '';
  const linked = (id) => `resume the proof step after the hold releases hold:${id}`;
  async function received(w, id, extra = '') {
    const out = await w.tool(`relay broadcast received ${id} --revision 1${extra}`);
    assert.equal(out.admitted, true, out.reason);
    assert.equal(out.result.rc, 0, out.result.stdout + out.result.stderr);
    return JSON.parse(out.result.stdout).operationId;
  }
  async function accept(w, id, receiptId, extra = '') {
    const out = await w.tool(`relay broadcast accept ${id} --revision 1 --receipt-id ${receiptId}${extra}`);
    assert.equal(out.admitted, true, out.reason);
    return out.result;
  }
  /** Receipt, acceptance, a verification, a request-linked park of each claim, a final verification. */
  async function closeout(w, id, tasks, { final = true } = {}) {
    const r = await received(w, id);
    assert.equal((await accept(w, id, r)).rc, 0);
    const first = await w.tool(`hq quiesce verify ${id}`);
    assert.equal(first.admitted, true, first.reason);
    for (const t of tasks) {
      const park = await w.tool(`tasks park ${t} '${linked(id)}'`);
      assert.equal(park.admitted, true, `park ${t}: ${park.reason}`);
      assert.equal(park.result.rc, 0, park.result.stdout + park.result.stderr);
    }
    if (!final) return null;
    const last = await w.tool(`hq quiesce verify ${id}`);
    assert.equal(last.admitted, true, last.reason);
    return last.result;
  }
  async function cohort(names, o) {
    const made = [];
    for (const name of names) made.push(await host.writer(name, o));
    writers.push(...made);
    host.register(writers);
    return made;
  }
  async function retire(...ws) {
    for (const w of ws) { await w.exit(); writers.splice(writers.indexOf(w), 1); }
    host.register(writers);
  }

  // Isolation: the run's Tasks registry starts empty and its project lies inside the run.
  const projects = JSON.parse((await host.user(['tasks', 'projects'])).stdout);
  assert.deepEqual(projects.projects, [], 'the disposable Tasks registry is empty');
  for (const argv of [['git', 'init', '-q', '-b', 'main'], ['git', 'commit', '-q', '--allow-empty', '-m', 'proof']]) {
    assert.equal((await host.user(argv)).rc, 0);
  }
  const top = (await host.user(['git', 'rev-parse', '--show-toplevel', '--absolute-git-dir'])).stdout.trim().split('\n');
  assert.deepEqual(top, [join(host.root, 'repo'), join(host.root, 'repo', '.git')], 'git writes stay in the run');
  assert.equal((await host.user(['tasks', 'init', '--prefix', 'pf'])).rc, 0);
  const where = JSON.parse((await host.user(['tasks', 'where'])).stdout);
  assert.ok(where.project.records.startsWith(`${host.root}/`), 'the disposable records lie inside the run');
  receipt.tasksVersion = (await host.user(['tasks', '--version'])).stdout.trim();
  const whoami = JSON.parse((await host.user(['relay', 'whoami', '--json'])).stdout);
  assert.equal(whoami.status, 'outside', 'the local user resolves outside every agent session');

  await t.test('1a fixture parity: the four pinned exchanges through HQ\'s fixture verifier', async () => {
    const cases = Object.fromEntries(JSON.parse(readFileSync(EXCHANGE, 'utf8')).cases.map((c) => [c.case, c]));
    const ask = (dir, request) => JSON.parse(spawnSync(join(dir, 'verifier'), { input: `${JSON.stringify(request)}\n`,
      encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: join(host.root, 'home') } }).stdout);
    /** @type {Record<string,string>} */ const dirs = {};
    for (const name of ['partial', 'quiescent', 'invalidated', 'released']) {
      dirs[name] = join(host.root, 'fixture', name);
      const out = spawnSync('python3', [join(HQ_TREE, 'tools', 'strong-hold-relay-smoke'), '--emit-fixture-verifier', dirs[name],
        '--case', name], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: join(host.root, 'home') } });
      assert.equal(out.status, 0, out.stderr);
    }
    const first = cases.partial.reply.request;
    const deadline = 4_000_000_000_000, openedAt = Date.now() - 1000, actor = { kind: 'local-user' };
    const granted = ask(dirs.partial, { schema: 1, call: 'authorize', id: first.id, revision: 0, host: first.host,
      issuer: actor, purpose: first.purpose, deadline, scope: first.scope, exemption: null, externalGaps: [] });
    assert.equal(granted.authorized, true);
    let hold = { id: first.id, purpose: first.purpose, scope: first.scope, revision: 1, membershipRevision: 1,
      configuration: granted.configuration, openedAt, deadline, close: null, acquisitionEnded: false, acquiredAt: null };
    let row = { agentId: first.recipient.agentId, process: first.recipient.process, received: { operationId: randomUUID(), at: openedAt },
      decision: { at: openedAt, result: { accepted: true, reason: null } }, parked: null, quiescent: null, released: null,
      observation: null, invalidation: null };
    const results = [];
    for (const [name, expected] of [['partial', 'entry-fenced'], ['quiescent', 'quiescent'], ['invalidated', 'incomplete'], ['released', 'released']]) {
      if (name === 'released') hold = { ...hold, revision: 2, close: { at: Date.now(), revision: 2, reason: 'explicit', actor, operationId: randomUUID() } };
      const request = cases[name].reply.request;
      const reply = ask(dirs[name], request);
      const result = applyObservation({ hold, row, previous: row, actor, operationId: randomUUID(), now: Date.now(), request, reply });
      row = result.row;
      const step = { case: name, valid: validBroadcastObservation(reply.observation), outcome: result.outcome,
        echoed: JSON.stringify(reply.request) === JSON.stringify(request), invalidatedFence: row.invalidation?.result?.observation?.fence ?? null,
        fixtureObservation: cases[name].reply.observation, hqObservation: reply.observation };
      results.push(step);
      assert.ok(step.valid && step.echoed, `${name}: ${JSON.stringify(step)}`);
      assert.equal(step.outcome, expected, name);
    }
    assert.equal(results[2].invalidatedFence, 'lost', 'the invalidation carries fence lost');
    record('1a fixture parity', null, results.map(({ case: c, outcome, invalidatedFence }) => ({ case: c, outcome, invalidatedFence })),
      { hqFixtureVerifier: 'strong-hold-relay-smoke --emit-fixture-verifier (FIXTURE-ONLY: arranged /proc, cgroup and boot id)', detail: results });
  });

  await t.test('1b recovery pilot: one writer through closeout, a service kill and release', async (t) => {
    t.after(settle);
    host.qualify({ 'claude-code': { sustained: true, shutdown: true } });
    const [w] = await cohort(['pilot']);
    await host.serve();
    const t1 = await task('pilot task');
    assert.equal((await w.run(['tasks', 'start', t1])).rc, 0);
    const id = await request('pilot');
    assert.equal((await attempt(w, 'pilot', 'early')).admitted, false, 'the fence refuses a covered write');
    await closeout(w, id, [t1]);
    const before = await status(id);
    await host.stopServe('SIGKILL');
    const during = await attempt(w, 'pilot', 'during');
    await host.serve();
    const v = await verify(id);
    const after = await status(id);
    record('1b pilot: kill and restart after closeout', before, after, { refusedWhileKilled: !during.admitted, verifyRc: v.rc });
    assert.equal(during.admitted, false);
    assert.equal(after.verdict, 'all-held', v.stdout + v.stderr);
    assert.equal((await release(id)).rc, 0);
    assert.equal((await attempt(w, 'pilot', 'after')).admitted, true);
    assert.equal(bytes('pilot'), 'after\n');
    assert.ok((await parks()).some((p) => p.id === t1), 'release resumes no task');
    await retire(w);
  });

  await t.test('1c partial cohort: idle owner, receipt-only, unsupported, late joiner, third actor', async (t) => {
    t.after(settle);
    host.qualify({ 'claude-code': { sustained: true, shutdown: false },
      codex: { sustained: false, gaps: ['codex: no qualified strong-hold route'] } });
    const [idle, receiptOnly, silent] = await cohort(['idle', 'receipt-only', 'silent']);
    const [codex] = await cohort(['codex'], { harness: 'codex' });
    const tIdle = await task('idle owner work'), tReceipt = await task('receipt-only work'), tSilent = await task('silent work');
    for (const [w, t] of [[idle, tIdle], [receiptOnly, tReceipt], [silent, tSilent]]) assert.equal((await w.run(['tasks', 'start', t])).rc, 0);
    const id = await request('partial cohort');
    receipt.holds.at(-1).actors = { issuer: 'local-user', idle: idle.agentId, receiptOnly: receiptOnly.agentId, silent: silent.agentId, codex: codex.agentId };

    // The idle claim holder under the entry fence: claim live, no receipt, its write refused.
    let before = { status: await status(id), claims: await claims() };
    const refused = await attempt(idle, 'partial', 'idle');
    const recipientFile = join(host.root, 'run', 'idle-recipient.json');
    writeFileSync(recipientFile, JSON.stringify(idle.member));
    const check = await host.user(['relay', 'broadcast', 'check', id, '--revision', '1', '--recipient', recipientFile]);
    let after = { status: await status(id), claims: await claims(), check: JSON.parse(check.stdout || 'null') };
    record('1c idle claim holder under the entry fence', before, after, { writeAdmitted: refused.admitted, refusal: refused.reason });
    assert.equal(refused.admitted, false);
    assert.equal(rowOf(await host.status(id), idle).reason, 'receipt pending');
    assert.ok(after.claims.some((c) => c.id === tIdle && c.live), 'the idle claim stays live');
    assert.equal(after.check?.outcome, 'entry-fenced', check.stdout + check.stderr);

    // Receipt-only and unsupported writers.
    before = await state(id);
    await received(receiptOnly, id);
    const codexWrite = await attempt(codex, 'partial', 'codex');
    after = await state(id);
    record('1c receipt-only and unsupported writers', before, after, { codexWriteAdmitted: codexWrite.admitted });
    assert.equal(rowOf(await host.status(id), receiptOnly).reason, 'decision pending');
    assert.equal(codexWrite.admitted, false, 'the unsupported harness is fenced too');
    assert.equal(after.coverageCurrent, false, 'coverage reports the unqualified harness');

    // A late joiner before its first write: registered when the guard first refuses it.
    const [joiner] = await cohort(['joiner']);
    before = await state(id);
    const joinWrite = await attempt(joiner, 'partial', 'joiner');
    after = await state(id);
    record('1c late joiner before first write', before, after, { writeAdmitted: joinWrite.admitted });
    assert.equal(before.lateJoiners, 1);
    assert.equal(joinWrite.admitted, false);
    assert.equal(after.lateJoiners, 0);
    assert.equal(after.membershipRevision, before.membershipRevision + 1);
    assert.equal(rowOf(await host.status(id), joiner).source, 'entrant');

    // A third actor, a recipient acting on another recipient's row or on the hold.
    before = await state(id);
    const foreign = await receiptOnly.tool(`relay broadcast check ${id} --revision 1 --recipient ${recipientFile}`);
    const foreignClose = await receiptOnly.tool(`relay broadcast close ${id} --revision 1`);
    after = await state(id);
    const outcome = (out) => out.admitted ? { guard: 'admitted', relay: out.result } : { guard: 'refused', reason: out.reason };
    record('1c third actor', before, after, { check: outcome(foreign), close: outcome(foreignClose) });
    for (const out of [foreign, foreignClose]) {
      if (out.admitted) {
        assert.notEqual(out.result.rc, 0);
        assert.match(out.result.stdout + out.result.stderr, /FORBIDDEN/);
      }
    }
    // The same third actor straight on the socket, past the guard: Relay itself refuses.
    const rawCheck = await host.socket('broadcast.check', { actor: receiptOnly.member, id, revision: 1, operationId: randomUUID(), recipient: idle.member });
    const rawClose = await host.socket('broadcast.close', { actor: receiptOnly.member, id, revision: 1, operationId: randomUUID() });
    after = await state(id);
    receipt.cases.at(-1).socket = { check: rawCheck, close: rawClose };
    assert.equal(rawCheck.error?.code, 'FORBIDDEN', JSON.stringify(rawCheck));
    assert.equal(rawClose.error?.code, 'FORBIDDEN', JSON.stringify(rawClose));
    assert.deepEqual(after.rows, before.rows);
    assert.equal(after.state, 'active');

    // A mismatched HQ binding and a fabricated verdict on the ordinary socket.
    before = await state(id);
    const local = { kind: 'local-user' };
    const mismatched = await host.socket('broadcast.check', { actor: local, id, revision: 1, operationId: randomUUID(),
      recipient: { ...idle.member, process: { ...idle.handle, start: String(Number(idle.handle.start) + 1) } } });
    const fake = { revision: Number.MAX_SAFE_INTEGER, configuration: 'forged', observedAt: Date.now(), refs: [], park: 'all',
      resources: true, handoff: true, fence: 'sustained', discharged: false, missing: null };
    const fabricated = await host.socket('broadcast.check', { actor: local, id, revision: 1, operationId: randomUUID(),
      recipient: joiner.member, reply: { request: null, observation: fake }, observation: fake, outcome: 'quiescent', verdict: 'all-held' });
    after = await state(id);
    // A well-formed check from a caller asserting the joiner's identity: Relay asks HQ, and only
    // HQ's answer counts. A receipt asserted the same way for the silent codex row records, since the
    // socket takes a registered actor at its word; it carries no park or fence evidence.
    const spoofedCheck = await host.socket('broadcast.check', { actor: joiner.member, id, revision: 1, operationId: randomUUID(), recipient: null });
    const forgedReceipt = await host.socket('broadcast.received', { actor: codex.member, id, revision: 1, operationId: randomUUID() });
    after = await state(id);
    record('1c mismatched binding and fabricated verdict', before, after, { mismatched, fabricated, spoofedCheck, forgedReceipt });
    assert.equal(mismatched.error?.code, 'NOT_FOUND', JSON.stringify(mismatched));
    assert.equal(fabricated.error?.code, 'INVALID_REQUEST', JSON.stringify(fabricated));
    assert.notEqual(spoofedCheck.outcome, 'quiescent', JSON.stringify(spoofedCheck));
    assert.ok(!after.rows.some((r) => r.milestones.includes('parked') || r.milestones.includes('quiescent')));
    assert.equal(after.verdict, 'incomplete');

    // The idle owner prompted through permitted closeout in the same session.
    before = { status: await status(id), claims: await claims() };
    const prompt = await idle.event('UserPromptSubmit', { prompt: 'continue the work' });
    await closeout(idle, id, [tIdle]);
    after = { status: await status(id), claims: await claims(), parks: await parks() };
    record('1c idle owner prompted through closeout', before, after, { promptOutput: prompt.output });
    const idleRow = rowOf(await host.status(id), idle);
    assert.deepEqual(idleRow.milestones, ['received', 'decision', 'parked', 'quiescent'], JSON.stringify(idleRow));
    assert.ok(!after.claims.some((c) => c.id === tIdle), 'the idle claim was parked');
    assert.ok(after.parks.some((p) => p.id === tIdle), 'a request-linked park exists');

    // The aggregate with uncovered writers.
    const v = await verify(id);
    const aggregate = await status(id);
    record('1c aggregate with uncovered writers', null, aggregate, { verify: v.stdout, verifyRc: v.rc });
    assert.equal(aggregate.verdict, 'incomplete');
    assert.equal(v.rc, 3);

    // Release: a never-acknowledged idle row discharges, its receipt stays empty and its claim intact.
    before = { status: await status(id), claims: await claims() };
    const out = await release(id);
    after = { status: await status(id), claims: await claims(), parks: await parks() };
    const silentWrite = await attempt(silent, 'partial', 'silent');
    record('1c release with a never-acknowledged row', before, after, { releaseRc: out.rc, release: out.stdout, silentWriteAdmitted: silentWrite.admitted });
    const silentRow = rowOf(await host.status(id), silent);
    assert.equal(after.status.verdict, 'released', out.stdout + out.stderr);
    assert.deepEqual(silentRow.milestones, ['released']);
    assert.equal(silentWrite.admitted, true, 'the silent row\'s guard discharged');
    assert.ok(after.claims.some((c) => c.id === tSilent && c.live), 'the silent claim stays intact');
    assert.ok(after.claims.some((c) => c.id === tReceipt), 'the receipt-only claim stays intact');
    assert.ok(after.parks.some((p) => p.id === tIdle), 'release resumes no task');
    for (const w of [idle, receiptOnly, joiner, codex]) assert.equal((await attempt(w, 'partial', w.name)).admitted, true, w.name);
    await retire(idle, receiptOnly, silent, codex, joiner);
  });

  await t.test('2 crash matrix, reassignment, close racing park, re-entry and admission loss', async (t) => {
    t.after(settle);
    host.qualify({ 'claude-code': { sustained: true, shutdown: false } });
    const [a, b, c] = await cohort(['crash-a', 'crash-b', 'crash-c']);
    const [ta, tb, tc] = [await task('crash a work'), await task('crash b work'), await task('crash c work')];
    for (const [w, t] of [[a, ta], [b, tb], [c, tc]]) assert.equal((await w.run(['tasks', 'start', t])).rc, 0);
    const id = await request('crash matrix');

    // A's acceptance persists, then the service dies before its reply is read.
    const ra = await received(a, id);
    const decideOp = randomUUID();
    let before = await state(id);
    const drop = host.sendOnly('broadcast.decide', { actor: a.member, id, revision: 1, operationId: decideOp, receiptId: ra,
      reason: null, decision: 'accept' });
    await host.persisted(decideOp);
    await host.stopServe('SIGKILL');
    drop();
    await host.serve();
    const replayed = await accept(a, id, ra, ` --operation-id ${decideOp}`);
    let after = await state(id);
    record('2 kill after acceptance persisted, before reply', before, after, { replay: replayed });
    assert.equal(replayed.rc, 0, replayed.stdout + replayed.stderr);
    assert.ok(rowOf(await host.status(id), a).milestones.includes('decision'));

    // B's receipt persists, then the service dies before its reply; B retries the same operation.
    const receiptOp = randomUUID();
    before = await state(id);
    const drop2 = host.sendOnly('broadcast.received', { actor: b.member, id, revision: 1, operationId: receiptOp });
    await host.persisted(receiptOp);
    await host.stopServe('SIGKILL');
    drop2();
    await host.serve();
    const again = await received(b, id, ` --operation-id ${receiptOp}`);
    after = await state(id);
    record('2 kill after receipt persisted, before reply', before, after, { replayedOperation: again });
    assert.equal(again, receiptOp);

    // B accepts while the service is down: nothing records; the retry after restart records once.
    await host.stopServe('SIGKILL');
    const acceptOp = randomUUID();
    const down = await accept(b, id, receiptOp, ` --operation-id ${acceptOp}`);
    await host.serve();
    const up = await accept(b, id, receiptOp, ` --operation-id ${acceptOp}`);
    record('2 kill at acceptance, before persistence', null, await status(id), { whileDown: down, afterRestart: up });
    assert.notEqual(down.rc, 0);
    assert.equal(up.rc, 0, up.stdout + up.stderr);

    // A parks in Tasks; the service dies before Relay acknowledges; verification after restart re-reads the park.
    assert.equal((await a.tool(`hq quiesce verify ${id}`)).admitted, true);
    const park = await a.tool(`tasks park ${ta} '${linked(id)}'`);
    assert.equal(park.result?.rc, 0, park.reason ?? park.result?.stderr);
    before = await state(id);
    await host.stopServe('SIGKILL');
    const blind = await a.tool(`hq quiesce verify ${id}`);
    await host.serve();
    const seen = await a.tool(`hq quiesce verify ${id}`);
    after = await state(id);
    record('2 kill after Tasks park, before Relay acknowledgement', before, after, { verifyWhileDown: blind.result, verifyAfter: seen.result });
    assert.notEqual(blind.result.rc, 0);
    assert.deepEqual(rowOf(await host.status(id), a).milestones, ['received', 'decision', 'parked', 'quiescent']);

    // Reassignment: the local user takes B's task; B cannot park another owner's claim.
    assert.equal((await b.tool(`hq quiesce verify ${id}`)).admitted, true);
    before = { status: await status(id), claims: await claims() };
    const take = await host.user(['tasks', 'start', tb, '--force', '--reason', 'reassigned during the writer-hold proof']);
    const bVerify = await b.tool(`hq quiesce verify ${id}`);
    const bPark = await b.tool(`tasks park ${tb} '${linked(id)}'`);
    after = { status: await status(id), claims: await claims(), parks: await parks() };
    record('2 reassignment during the hold', before, after, { take, bVerify: bVerify.result, bPark: { admitted: bPark.admitted, reason: bPark.reason, result: bPark.result } });
    assert.equal(take.rc, 0, take.stdout + take.stderr);
    assert.ok(!after.parks.some((p) => p.id === tb), 'B did not park the reassigned task');
    assert.ok(!rowOf(await host.status(id), b).milestones.includes('parked'));
    assert.equal((await host.user(['tasks', 'park', tb, 'reassignment case done'])).rc, 0);

    // C closes out up to its park while the local user releases: close racing park.
    const rc = await received(c, id);
    await accept(c, id, rc);
    assert.equal((await c.tool(`hq quiesce verify ${id}`)).admitted, true);
    before = { status: await status(id), claims: await claims() };
    const [cPark, rel] = await Promise.all([c.tool(`tasks park ${tc} '${linked(id)}'`), release(id)]);
    after = { status: await status(id), claims: await claims(), parks: await parks() };
    record('2 close racing park', before, after, { park: { admitted: cPark.admitted, rc: cPark.result?.rc, reason: cPark.reason }, release: rel });
    assert.equal(after.status.verdict, 'released', rel.stdout + rel.stderr);
    for (const w of [a, b, c]) assert.equal((await attempt(w, 'crash', w.name)).admitted, true, `${w.name} discharged`);
    assert.ok(after.parks.some((p) => p.id === ta), 'no automatic resumption');

    // Re-entry routes under a second hold: prompt, a turn without a prompt, a child, a restart.
    const id2 = await request('re-entry');
    before = await state(id2);
    const prompt = await a.event('UserPromptSubmit', { prompt: 'keep going' });
    const afterPrompt = await attempt(a, 'reentry', 'prompt');
    const goal = await attempt(b, 'reentry', 'goal');
    const child = await a.guard('PreToolUse', { tool_name: 'Bash', tool_input: { command: `echo child >> ${host.target('reentry')}` },
      tool_use_id: 'child-1', agent_id: 'subagent-1', agent_type: 'general-purpose' });
    await retire(c);
    const [c2] = await cohort(['crash-c'], { session: c.session });
    const start = await c2.event('SessionStart', { source: 'resume' });
    const restarted = await attempt(c2, 'reentry', 'restart');
    after = await state(id2);
    record('2 re-entry routes under a fence', before, after, { promptOutput: prompt.output, prompt: afterPrompt.admitted, goal: goal.admitted,
      child: child.output, sessionStart: start.output, restart: restarted.admitted });
    assert.equal(afterPrompt.admitted, false);
    assert.equal(goal.admitted, false);
    assert.equal(child.output?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.equal(restarted.admitted, false);
    assert.equal(bytes('reentry'), '');
    assert.equal(rowOf(await host.status(id2), c2)?.source, 'entrant', 'the restarted incarnation is a new row');

    // Loss of admission: the service restarts with broadcast admission off.
    await host.stopServe();
    await host.serve({ admission: false });
    before = await state(id2);
    const blocked = await host.user(['hq', 'quiesce', 'request', '--id', randomUUID(), '--purpose', 'shared-subsystem', '--scope', 'other',
      '--reason', 'admission off', '--deadline', '10m']);
    const fenced = await attempt(a, 'reentry', 'admission');
    const late = await received(b, id2);
    after = await state(id2);
    record('2 loss of admission', before, after, { newRequest: blocked, writeAdmitted: fenced.admitted, receiptRecorded: Boolean(late) });
    assert.notEqual(blocked.rc, 0);
    assert.match(blocked.stdout + blocked.stderr, /ADMISSION_DISABLED/);
    assert.equal(fenced.admitted, false, 'an open hold stays fenced without admission');
    const rel2 = await release(id2);
    assert.equal(rel2.rc, 0, rel2.stdout + rel2.stderr);
    await host.stopServe();
    await host.serve();
    await retire(a, b, c2);
  });

  await t.test('2 a crashed writer\'s claim during a hold', async (t) => {
    t.after(settle);
    host.qualify({ 'claude-code': { sustained: true, shutdown: false } });
    const [p, q] = await cohort(['crashed-p', 'survivor-q']);
    const [tp, tq] = [await task('crashed p work'), await task('survivor q work')];
    for (const [w, t] of [[p, tp], [q, tq]]) assert.equal((await w.run(['tasks', 'start', t])).rc, 0);
    const id = await request('crashed writer');
    // P dies before any hook of its runs under the fence, so HQ holds no binding for it.
    await p.exit();
    writers.splice(writers.indexOf(p), 1);
    const before = await state(id);
    const survivor = await closeout(q, id, [tq]);
    const after = await state(id);
    record('2 crashed writer claim', before, after, { survivorVerify: survivor, pClaim: after.claims.find((c) => c.id === tp) ?? null,
      pRow: rowOf(await host.status(id), p) });
    assert.equal(before.claims.find((c) => c.id === tp)?.live, false, 'Tasks reads the dead session\'s claim not live by its pid');
    assert.ok(!after.claims.some((c) => c.id === tp && c.live), 'and never counts it live afterwards');
    assert.deepEqual(rowOf(await host.status(id), q).milestones, ['received', 'decision', 'parked', 'quiescent'], survivor.stdout);
    assert.equal(rowOf(await host.status(id), p).reason, 'binding unavailable');
    assert.equal(after.verdict, 'incomplete', 'a crashed recipient keeps the hold incomplete until the issuer decides');
    host.register(writers);
    assert.equal((await release(id)).rc, 0);
  });

  await t.test('2 timed cases with the real HQ producer', async (t) => {
    t.after(settle);
    t.after(() => host.gate.reset());
    host.qualify({ 'claude-code': { sustained: true, shutdown: false } });
    const [d, e] = await cohort(['timed-d', 'timed-e']);
    const [td, te] = [await task('timed d work'), await task('timed e work')];
    for (const [w, t] of [[d, td], [e, te]]) assert.equal((await w.run(['tasks', 'start', t])).rc, 0);

    // A genuine observation reply held until after release commits, then delivered.
    const id = await request('delayed reply');
    await closeout(d, id, [td], { final: false });
    host.gate.hold();
    const pending = d.tool(`hq quiesce verify ${id}`);
    for (let i = 0; i < 500 && !host.gate.held(); i++) await sleep(10);
    assert.ok(host.gate.held(), 'the verifier holds a computed reply');
    const before = await status(id);
    const close = await host.user(['relay', 'broadcast', 'close', id, '--revision', '1']);
    host.gate.deliver();
    const late = await pending;
    const after = await status(id);
    const heldReply = JSON.parse(readFileSync(join(host.root, 'gate', 'held'), 'utf8'));
    record('2 delayed genuine reply after release', before, after, { close, heldObservation: heldReply.observation, verify: late.result });
    assert.equal(close.rc, 0, close.stdout + close.stderr);
    assert.equal(after.revision, 2);
    const dRow = rowOf(await host.status(id), d);
    assert.ok(!dRow.milestones.includes('quiescent') && !dRow.milestones.includes('parked'), JSON.stringify(dRow));
    const rel = await release(id);
    assert.equal(rel.rc, 0, rel.stdout + rel.stderr);
    host.gate.reset();

    // Acceptance before the acquisition deadline, park verification after it.
    const id2 = await request('expiry', { deadline: '12s' });
    const opened = Date.now();
    const r = await received(e, id2);
    await accept(e, id2, r);
    assert.equal((await e.tool(`hq quiesce verify ${id2}`)).admitted, true);
    await sleep(Math.max(0, opened + 13_000 - Date.now()));
    const before2 = await status(id2);
    const park = await e.tool(`tasks park ${te} '${linked(id2)}'`);
    const v = await e.tool(`hq quiesce verify ${id2}`);
    // HQ's command stops at Relay's acquisitionEnded flag; a direct check makes Relay ask HQ's
    // verifier itself, so Relay's own deadline rule decides what a genuine late answer is worth.
    const direct = await host.socket('broadcast.check', { actor: e.member, id: id2, revision: 1, operationId: randomUUID(), recipient: null });
    await host.stopServe('SIGKILL');
    await host.serve();
    const blocked = await attempt(e, 'expiry', 'after-restart');
    const after2 = await status(id2);
    record('2 acceptance before the deadline, park verified after it', before2, after2,
      { park: { admitted: park.admitted, rc: park.result?.rc, reason: park.reason }, verify: v.result, directCheck: direct, writeAfterRestart: blocked.admitted });
    assert.equal(direct.outcome, 'acquisition-expired', JSON.stringify(direct));
    assert.equal(after2.verdict, 'incomplete');
    assert.equal(after2.acquisitionEnded, true);
    assert.ok(!rowOf(await host.status(id2), e).milestones.includes('quiescent'));
    assert.equal(blocked.admitted, false, 'the covered write stays blocked across restart');
    const rel2 = await release(id2);
    assert.equal(rel2.rc, 0, rel2.stdout + rel2.stderr);
    assert.equal((await attempt(e, 'expiry', 'released')).admitted, true, 'only the explicit close discharged it');
    await retire(d, e);
  });

  await t.test('3 all-supported cohort: revoke between writes, service loss mid-operation, overlap, external gap', async (t) => {
    t.after(settle);
    host.qualify({ 'claude-code': { sustained: true, shutdown: true } });
    const [f, g] = await cohort(['all-f', 'all-g']);
    const [tf, tg] = [await task('all f work'), await task('all g work')];
    for (const [w, t] of [[f, tf], [g, tg]]) assert.equal((await w.run(['tasks', 'start', t])).rc, 0);
    /** The issuer's maintenance step: write only while a fresh local verification reads all-held. */
    async function step(id, file, text) {
      const v = await verify(id);
      const s = await status(id);
      if (v.rc !== 0 || s.verdict !== 'all-held') return { wrote: false, verdict: s.verdict, verify: v.stdout };
      appendFileSync(host.target(file), `${text}\n`);
      return { wrote: true, verdict: s.verdict };
    }

    // All held, then revoked between two stoppable writes: the second never starts.
    const id = await request('revocation');
    await closeout(f, id, [tf]);
    await closeout(g, id, [tg]);
    const first = await step(id, 'maintained', 'write-1');
    const before = await status(id);
    host.requalify();
    const second = await step(id, 'maintained', 'write-2');
    const after = await status(id);
    const fWrite = await attempt(f, 'maintained', 'competing');
    record('3 revoke between two stoppable writes', before, after, { first, second, competingAdmitted: fWrite.admitted });
    assert.equal(first.wrote, true, JSON.stringify(first));
    assert.equal(second.wrote, false);
    assert.equal(bytes('maintained'), 'write-1\n');
    assert.equal(fWrite.admitted, false, 'a lost configuration keeps writers fenced');
    assert.equal((await release(id)).rc, 0);

    // An indivisible operation through a service stop, with competing writes before, during and after.
    const id2 = await request('indivisible');
    for (const w of [f, g]) await closeout(w, id2, []);
    const begin = await step(id2, 'indivisible', 'part-1');
    assert.equal(begin.wrote, true, JSON.stringify(begin));
    const competing = { before: (await attempt(f, 'indivisible', 'f-before')).admitted };
    await host.stopServe();
    competing.during = (await attempt(g, 'indivisible', 'g-during')).admitted;
    await host.serve();
    competing.after = (await attempt(f, 'indivisible', 'f-after')).admitted;
    appendFileSync(host.target('indivisible'), 'part-2\n');
    record('3 indivisible operation through service loss', null, await status(id2), { competing, bytes: bytes('indivisible') });
    assert.deepEqual(competing, { before: false, during: false, after: false });
    assert.equal(bytes('indivisible'), 'part-1\npart-2\n');

    // An overlapping hold stays in force through the other's explicit release.
    const id3 = await request('overlap', { scope: 'cache' });
    const rel = await release(id2);
    const overlapped = await attempt(f, 'overlap', 'during-overlap');
    const afterRelease = await status(id2);
    record('3 overlapping hold through release', null, afterRelease, { release: rel, writeAdmitted: overlapped.admitted, refusal: overlapped.reason, remaining: id3,
      relayRemainingHoldIds: afterRelease.rows.map((r) => r.remainingHoldId),
      note: 'HQ fences the whole host under any strong hold (its ruling 2); Relay reports a remaining hold by scope, so a shared-subsystem hold on another scope is not named' });
    assert.equal(rel.rc, 0, rel.stdout + rel.stderr);
    assert.equal(overlapped.admitted, false, 'the remaining hold still fences');
    assert.match(overlapped.reason, new RegExp(id3));
    assert.equal((await release(id3)).rc, 0);
    assert.equal((await attempt(f, 'overlap', 'after-both')).admitted, true);

    // Every local row acknowledged and held, with a declared external writer: still incomplete.
    const id4 = await request('external gap', { gaps: ['automation on another sharing host'] });
    for (const w of [f, g]) await closeout(w, id4, []);
    const v4 = await verify(id4);
    const gap = await status(id4);
    record('3 external writer gap with every local row held', null, gap, { verify: v4.stdout, verifyRc: v4.rc });
    assert.ok(gap.rows.every((row) => row.milestones.includes('quiescent')), JSON.stringify(gap.rows));
    assert.equal(gap.verdict, 'incomplete');
    assert.deepEqual(gap.gaps, ['automation on another sharing host']);
    assert.equal((await release(id4)).rc, 0);
    await retire(f, g);
  });

  await t.test('4 shutdown: parked but unfenced against saved and fenced, then abandoned', async (t) => {
    t.after(settle);
    // Parked but unfenced: the harness is not qualified to sustain its fence.
    host.qualify({ 'claude-code': { sustained: false, shutdown: false, gaps: ['claude-code: not qualified'] } });
    const [h, i] = await cohort(['shut-h', 'shut-i']);
    const [th, ti] = [await task('shutdown h work'), await task('shutdown i work')];
    for (const [w, t] of [[h, th], [i, ti]]) assert.equal((await w.run(['tasks', 'start', t])).rc, 0);
    const id = await request('shutdown, unfenced', { purpose: 'save-for-shutdown', scope: 'host' });
    for (const [w, t] of [[h, th], [i, ti]]) await closeout(w, id, [t]);
    const v = await verify(id);
    const unfenced = await status(id);
    record('4 parked but unfenced cohort', null, unfenced, { verify: v.stdout, parks: await parks() });
    assert.ok(unfenced.rows.every((row) => row.milestones.includes('parked') && !row.milestones.includes('quiescent')), JSON.stringify(unfenced.rows));
    assert.equal(unfenced.verdict, 'incomplete');
    assert.equal((await release(id)).rc, 0);
    await retire(h, i);

    // Saved and fenced: qualified for sustained fencing and shutdown evidence.
    host.qualify({ 'claude-code': { sustained: true, shutdown: true } });
    const [j, k] = await cohort(['shut-j', 'shut-k']);
    const [tj, tk] = [await task('shutdown j work'), await task('shutdown k work')];
    for (const [w, t] of [[j, tj], [k, tk]]) assert.equal((await w.run(['tasks', 'start', t])).rc, 0);
    const id2 = await request('shutdown, fenced', { purpose: 'save-for-shutdown', scope: 'host' });
    for (const [w, t] of [[j, tj], [k, tk]]) await closeout(w, id2, [t]);
    const v2 = await verify(id2);
    const ready = await host.status(id2);
    const evidence = ready.rows.map((row) => ({ agentId: row.agentId, resources: row.quiescent?.result?.resources,
      handoff: row.quiescent?.result?.handoff, park: row.quiescent?.result?.park, refs: row.quiescent?.result?.refs }));
    const nextSteps = (await parks()).filter((p) => [tj, tk].includes(p.id));
    record('4 saved and fenced cohort', null, view(ready), { verify: v2.stdout, evidence, nextSteps });
    assert.equal(ready.verdict, 'ready-for-shutdown', v2.stdout + v2.stderr);
    assert.ok(evidence.every((row) => row.resources === true && row.handoff === true), JSON.stringify(evidence));

    // Abandon the shutdown: explicit release, separate discharges, no resumption, no poweroff.
    const rel = await release(id2);
    const after = { status: await status(id2), claims: await claims(), parks: await parks() };
    record('4 shutdown abandoned and released', null, after, { release: rel });
    assert.equal(rel.rc, 0, rel.stdout + rel.stderr);
    assert.ok(after.status.rows.every((row) => row.milestones.includes('released')));
    assert.ok([tj, tk].every((t) => after.parks.some((p) => p.id === t)), 'parks remain; nothing resumed');
    assert.ok(![tj, tk].some((t) => after.claims.some((c) => c.id === t)), 'no claim was taken back');
    for (const w of [j, k]) assert.equal((await attempt(w, 'shutdown', w.name)).admitted, true);
    await retire(j, k);
  });

  // What the run cannot show, from HQ's shipped qualification and the run's own scope.
  const shipped = readFileSync(join(HQ_TREE, 'examples', 'harnesses', 'strong-hold-coverage.toml'), 'utf8');
  receipt.gaps.push(
    { gap: 'every shipped harness is unqualified for strong holds', evidence: [...shipped.matchAll(/^\[([^\]]+)\][^[]*?sustained = (\w+)/gms)].map((m) => `${m[1]} sustained=${m[2]}`), owner: 'hq-60eb69' },
    { gap: 'this run arranged qualification files; real re-entry routes (prompt, goal turn, child and background wake, SessionStart after restart) and the Codex unhooked paths are not qualified', owner: 'hq-60eb69' },
    { gap: 'other sharing hosts and automation outside hooked sessions are not covered; the import owner must coordinate them independently', owner: 'import owner' },
    { gap: 'a claim Tasks records without a pid (Codex sessions; a Claude session without CLAUDE_PID) stays live by TTL; while HQ holds no binding for its session it withholds park evidence from every row on the host (seen in development runs of this proof before its writers exported CLAUDE_PID)', owner: 'hq-60eb69 (qualification); operator release' },
    { gap: 'Relay names a remaining hold by scope while HQ fences the whole host under any strong hold; after one hold releases, a shared-subsystem hold on another scope still refuses writes but is not reported as remaining', owner: 'relay-372d97' },
    { gap: 'a same-user process writing Relay\'s socket directly can assert a live registered actor\'s receipt or decision (the documented same-UID trust, docs/holds.md Broadcast socket contract); park and fence evidence still come only from HQ', owner: 'documented limit' },
    { gap: 'installed routes, live wiring and rollback-window closure', owner: 'relay-b65f84, relay-887952, hq-50b5f3, relay-2b9c2f, trans-a2455d' },
  );
  failed = false;
});
