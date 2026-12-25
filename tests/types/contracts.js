// Checked by just check, never executed: these errors must remain compiler errors.
import { validateHandle, validateEvent } from '../../src/protocol.js';
import { normalizeHookEvent, registryEventFor } from '../../src/adapters/hook-event.js';
import { validateMessage, checkAnswer } from '../../src/interaction/message.js';
import { createEntry } from '../../src/interaction/lifecycle.js';
import { makeLaunch, endLaunch } from '../../src/interaction/launch.js';
import { nativeAnswers } from '../../src/routes/claude-code.js';
import { connectSocket } from '../../src/serve/client.js';
import { connectInbox, replyMessage } from '../../src/serve/public-inbox/client.js';
import { qualifyRoutes } from '../../src/install/qualification.js';

const handle = validateHandle({ platform: 'linux', host: 'host', bootId: null, pid: 1, start: '0' });
/** @type {import('../../src/types.js').Handle} */
const sameHandle = handle;
// @ts-expect-error Process starts are decimal strings, never numbers.
handle.start = 123;

const event = validateEvent({});
// @ts-expect-error Background counts are numbers.
event.background = { agents: '1', other: 0 };
// @ts-expect-error Event kinds use the normalized vocabulary.
event.kind = 'PreToolUse';
// @ts-expect-error Registry tools have a name.
event.tool = { command: 'true', input: {} };

const hookEvent = normalizeHookEvent('agy', 'Stop', '{}', { invokingCwd: '/' });
// @ts-expect-error A valid identity Fact carries the identity value.
hookEvent.identity = { status: 'valid' };
// @ts-expect-error Hook kinds use the hook vocabulary.
hookEvent.kind = 'Stop';
// @ts-expect-error The hook event schema is 2.
hookEvent.schema = 1;
/** @type {import('../../src/types.js').Event|null} */
const registryEvent = registryEventFor(hookEvent);
/** @type {import('../../src/types.js').RegistryAccess} */
// @ts-expect-error A ready registry position carries its generation and revision.
const access = { status: 'ready' };
/** @type {import('../../src/types.js').Subscriber} */
// @ts-expect-error A subscriber role is guard, notice or observer.
const watcher = { name: 'w', role: 'watcher', kinds: ['prompt'], harnesses: null, tools: null, nativeEvents: null, argv: ['/bin/true'], timeoutMs: 1 };
/** @type {import('../../src/types.js').Subscriber} */
const emptyPrivateGuard = { name: 'g', role: 'guard', kinds: ['before-tool'], harnesses: ['claude-code'], tools: null, nativeEvents: null, argv: ['true'], timeoutMs: 100, privateFields: [] };
/** @type {import('../../src/types.js').Subscriber} */
const badPrivateGuard = { name: 'g', role: 'guard', kinds: ['before-tool'], harnesses: ['claude-code'], tools: null, nativeEvents: null, argv: ['true'], timeoutMs: 100,
  // @ts-expect-error privateFields is an array of { nativeEvent, fields } selections, never a string list.
  privateFields: ['command'] };

const message = validateMessage({});
if (message.kind === 'question') {
  const entry = createEntry(message, { handback: false, waiter: sameHandle, now: 0 });
  // @ts-expect-error A notice cannot replace a question in its entry.
  entry.question = /** @type {import('../../src/types.js').NoticeMessage} */ ({});
  // @ts-expect-error Answer validation takes an answer body, never a message envelope.
  checkAnswer(message.body, message);
  // @ts-expect-error The native route consumes an answer body.
  nativeAnswers(message, { answerId: 'answer', surface: 'cli', outcome: 'answered', artifactRevision: null, values: { q1: { type: 'choice', optionIds: [1] } } });
}

const connection = await connectSocket('/unused');
const result = await connection.request('list');
if (result.ok) {
  /** @type {import('../../src/types.js').Entry[]} */
  const entries = result.entries;
  // @ts-expect-error A list response has no question answer.
  result.entry.answer;
  for (const entry of entries) {
    if (entry.kind === 'notice') {
      // @ts-expect-error Notice entries have no question route.
      entry.route.waiter;
    }
  }
}
// @ts-expect-error Unknown socket operations cannot be sent by checked callers.
connection.request('bogus');

/** @type {import('../../src/types.js').Agent} */
const row = { id: 'codex:w', harness: 'codex', sessionId: 'w', scope: 'worker', root: 'codex:r', process: null,
  cwd: '/repo', repoRoot: null, remote: null, projectKey: '/repo', project: 'repo', state: 'idle', updatedAt: 0 };
// @ts-expect-error Registry scopes are session, process or worker.
row.scope = 'thread';
// @ts-expect-error A root is an agent id, never a number.
row.root = 1;

const taken = await connection.request('take', { id: 'unused' });
if (taken.ok) {
  const body = taken.entry.answer.body;
  // @ts-expect-error A take reply is an entry, not a list.
  taken.entries;
}

const codexPublic = await connection.request('get', { id: 'unused' });
if(codexPublic.ok&&codexPublic.entry.kind==='question') {
  // @ts-expect-error Private connector identity/mapping never belongs to a socket response.
  codexPublic.entry.route.connector;
}
/** @param {import('../../src/types.js').Inbox} inbox @param {import('../../src/types.js').CodexOwner} owner */
async function codexOwnership(inbox,owner) {
  await inbox.codexHanded('id',owner);
  // @ts-expect-error A hook process handle is not a connector owner.
  await inbox.codexHanded('id',sameHandle);
  // @ts-expect-error Raw RPC ids cannot authorize a handoff.
  await inbox.codexHanded('id',1);
}

/** @type {import('../../src/types.js').Harness} */
const agyHarness = 'agy';
/** @type {import('../../src/types.js').Adapter['nativeFields']} */
const agyNativeFields = (data, nativeEvent) => ({ ...data, nativeEvent });
/** @type {Pick<import('../../src/types.js').Adapter, 'nativeFields' | 'failureExitCode'>} */
const agyAdapter = { nativeFields: agyNativeFields, failureExitCode: 0 };
/** @type {NonNullable<import('../../src/types.js').Question['native']>['harness']} */
const askHarness = 'codex';
/** @type {NonNullable<import('../../src/types.js').Question['native']>['harness']} */
// @ts-expect-error agy has no interaction route.
const noAgyAsk = 'agy';

/** @type {import('../../src/types.js').RegistryOptions} */
const agyRegistryOpts = {
  agyAppDataDir: '/tmp/agy',
  env: { ANTIGRAVITY_APP_DATA_DIR: '/tmp/agy' },
  importSqlite: () => import('node:sqlite'),
};
/** @type {import('../../src/types.js').RegistryOptions} */
const badAgyRegistryOpts = {
  // @ts-expect-error agyAppDataDir must be string, null, or undefined.
  agyAppDataDir: 123,
};

/** @type {import('../../src/types.js').ContractCheck} */
const observedCell = { status: 'drift', at: '2026-12-03T11:36:00Z', evidence: ['notice context missing'] };
/** @type {import('../../src/types.js').ContractCheck} */
// @ts-expect-error A stored contract cell is an observation: failed is retired, and carried is derived by install.
const carriedCell = { status: 'carried', at: '2026-12-03', evidence: ['x'] };
/** @type {import('../../src/types.js').ContractCheck} */
// @ts-expect-error Every contract cell records when it was observed.
const timelessCell = { status: 'passed', evidence: ['x'] };
/** @type {import('../../src/types.js').BuildCheck} */
// @ts-expect-error drift is a contract observation, never a build result.
const driftedBuild = { status: 'drift', evidence: ['x'] };
/** @type {import('../../src/types.js').HookQualification} */
// @ts-expect-error The record is schema 2; schema 1 is no longer read.
const schemaOne = { schema: 1, harness: 'claude-code', build: [], contract: [] };
/** @type {import('../../src/types.js').ResolvedCheck} */
// @ts-expect-error An admitted check is passed or not-applicable, never drift.
const resolvedDrift = { status: 'drift', provenance: 'observed', from: { version: '2.1.335', at: '2026-12-03' } };

const routeTarget = { harness: 'claude-code', version: '2.1.335', mode: 'interactive', platform: 'linux', relayCommit: null, configDigest: 'b'.repeat(64) };
/** @type {import('../../src/types.js').MergedQualification} */
const merged = { harness: 'claude-code', build: [], cells: [] };
/** @type {{routes: unknown[], warnings: string[]}} */
const admittedRoutes = qualifyRoutes({ harness: 'claude-code', qualification: merged, routes: [{ event: 'Stop', role: 'guard', outerMs: 600000 }], target: routeTarget });
// @ts-expect-error qualifyRoutes takes the merged record (mergeQualification), never the committed one.
qualifyRoutes({ harness: 'claude-code', qualification: schemaOne, routes: [], target: routeTarget });
// @ts-expect-error A route names its outer budget, as requiredRoutes returns it.
qualifyRoutes({ harness: 'claude-code', qualification: merged, routes: [{ event: 'Stop', role: 'guard' }], target: routeTarget });

const launch = makeLaunch({ id: 'id', launcher: handle, label: 'worker' }, 0);
/** @type {import('../../src/types.js').Entry} */
const launchIsEntry = launch;
// @ts-expect-error A launch ends only by leave or a dead launcher.
endLaunch(launch, 1, 'expired');
// @ts-expect-error A launch is open or ended.
launch.state = 'active';

import { dispatchHook, loadSubscribers, paths, reconcile } from '../../src/index.js';
const subscriber = { subscribersPath: '/private/policy.json' };
loadSubscribers(subscriber);
reconcile(subscriber);
// @ts-expect-error A directory cannot select policy.
loadSubscribers({ configDir: '/private' });
// @ts-expect-error State paths do not include subscriber paths.
paths().subscribersPath;
// @ts-expect-error Reconciliation requires explicit policy.
reconcile({});
// @ts-expect-error Dispatch requires explicit policy.
dispatchHook({ harness: 'codex', nativeEvent: 'Stop', input: process.stdin });

// The signatures of relay/inbox-client are a contract with consumers outside relay (docs/api.md, "Inbox client").
/** @typedef {import('../../src/types.js').PublicEntry} PublicEntry */
/** @typedef {import('../../src/types.js').PublicQuestionEntry} PublicQuestionEntry */
/** @typedef {import('../../src/types.js').Message} Message */
/** @typedef {{mode: 'here'|'away', updatedAt: number}} Presence */
/**
 * @template T
 * @typedef {({ok: true} & T)
 *   |{ok: false, error: {code: string, message: string}, entry: PublicEntry|null, answer?: Message, revision?: string}
 *   |{ok: false, error: {code: string, message: string}}} Reply
 */
/** @typedef {{protocol: number, schema: number, relay: string,
 *   list(selection?: {since?: number, states?: string[]}): Promise<Reply<{seq: number, entries: PublicEntry[]}>>,
 *   get(id: string): Promise<Reply<{entry: PublicEntry}>>,
 *   watch(since: number, onEvent: (event: {type: 'entry', entry: PublicEntry}|{type: 'presence', presence: Presence}) => void): Promise<Reply<{seq: number}>>,
 *   answer(message: Message): Promise<Reply<{entry: PublicQuestionEntry}>>,
 *   defer(message: Message): Promise<Reply<{entry: PublicQuestionEntry}>>,
 *   presence(): Promise<Reply<{presence: Presence}>>,
 *   setPresence(mode: 'here'|'away'): Promise<Reply<{presence: Presence}>>,
 *   closed: Promise<void>, close(): void}} ExpectedConnection */
/** @type {(options?: {env?: NodeJS.ProcessEnv, signal?: AbortSignal, protocols?: readonly number[]}) => Promise<ExpectedConnection>} */
const connectAsDocumented = connectInbox;
/** @type {(entry: PublicQuestionEntry, kind: 'answer'|'defer', surface: 'phone'|'desktop'|'cli'|'terminal', body: Record<string, unknown>, options?: {id?: string, now?: number}) => Message} */
const replyAsDocumented = replyMessage;
/** @satisfies {Record<keyof ExpectedConnection, true>} */
const connectionKeys = { protocol: true, schema: true, relay: true, list: true, get: true, watch: true, answer: true, defer: true, presence: true, setPresence: true, closed: true, close: true };
/** @type {Record<keyof import('../../src/types.js').InboxConnection, true>} */
const sameConnectionKeys = connectionKeys;

const inbox = await connectInbox({ protocols: [1] });
const read = await inbox.get('unused');
if (!read.ok) {
  // @ts-expect-error Only a refusal carries an entry: a failure has to be told apart first.
  read.entry;
  if ('entry' in read) {
    /** @type {PublicEntry|null} */
    const refusedEntry = read.entry;
  }
} else if (read.entry.kind === 'question') {
  await inbox.answer(replyMessage(read.entry, 'answer', 'phone', {}));
  // @ts-expect-error A withdrawal is not a reply.
  replyMessage(read.entry, 'withdrawal', 'phone', {});
}
// @ts-expect-error Presence is here or away.
inbox.setPresence('busy');
// @ts-expect-error The client exposes the public operations alone.
inbox.request('take');
