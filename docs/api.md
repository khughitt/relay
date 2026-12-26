# Relay API

Type: guide, data model; document types 1.

`relay` provides normalized agent lifecycle observation, a host-local live-agent registry (`agents.json`), a hook guard and observer dispatcher, and a durable interaction inbox (`relay serve`, `relay ask`, `relay inbox`, `relay presence`, `relay peer`). Direct `applyEvent` performs no policy check; `dispatchHook` runs configured guards before optional enrichment and registry publication and retains their decision when observation fails. No live hooks or plugins are registered by installing the package alone.

Runtime floor: Node >=22, ES modules, Node built-ins. No install lifecycle scripts. The one runtime dependency, `jsonc-parser`, is installed by npm with `relay` and used only by `relay install`.

Package `"relay"` exports (`package.json`):

- `.` (`./src/index.js`): named root exports documented below.
- `./pi` (`./integrations/pi/index.js`): named export `bind(pi, { bin, subscribersPath, node? })` for a host wrapper.
- `./fixtures/handles.json` (`./tests/fixtures/handles.json`): portable process-handle schema fixtures.
- `./fixtures/ancestry.json` (`./tests/fixtures/ancestry.json`): portable process-ancestry fixtures.
- `./fixtures/whoami.json` (`./tests/fixtures/whoami.json`): portable calling-session conformance cases.
- `./qualification` (`./src/install/qualification.js`): the schema-2 HookQualification record and route admission, for a settings generator or preflight outside relay ([Route qualification exports](#route-qualification-exports); [adapters.md](adapters.md#route-qualification)).
- `./qualification/store` (`./src/qualification/index.js`): the host contract store's reader and writers, and the shared observations file's reader, writer declaration and promotion ([Route qualification exports](#route-qualification-exports)).
- `./fixtures/hook-qualification.json` (`./tests/fixtures/hook-qualification.json`): a valid agy HookQualification record whose unproven checks carry open owners; its routes do not qualify.
- `./inbox-client` (`./src/serve/public-inbox/client.js`): the client of the [public inbox protocol](questions.md#public-inbox-protocol), for a consumer such as a phone adapter ([Inbox client](#inbox-client)).
- `./schemas/interaction/message.schema.json`: the JSON Schema of interaction messages, `$id` `relay:interaction/message/1`.

Companion reference documents:

- [Live-Agent Registry and Lock Protocol](registry.md): `$STATE/agents.json` schema 2, `$STATE/agents.lock` and `$STATE/agents.lock.reclaim` tokens, start-time intervals, liveness sweeps, and `reapRegistry`.
- [Harness Adapters, Hook Dispatch, and Model Resolution](adapters.md): `Event` contract, session and terminal process ancestry, per-harness event mappings, Codex worker rows and root retirement, `agy` conversation retirement and subagent rows, Codex and `agy` model resolution, and `relay hook` budgets, guard protocol, and observer protocol.
- [Interaction Messages, Inbox Service, and Question Routes](questions.md): interaction message and entry schemas, 9-state lifecycle, `$STATE/serve.sock` NDJSON protocol, loopback/Tailscale HTTP guard, and the Claude Code and Codex question routes.
- [Quiet-Host Holds and Broadcasts](holds.md): `quiet-host.` and `broadcast.` socket operations, launch admission, the HQ verifier exchanges, and their error codes.

## Public interfaces

Type notation documents JavaScript values; no TypeScript toolchain is required at runtime.

```ts
type ActiveHarness = 'claude-code' | 'codex' | 'agy' | 'pi';
type Diagnostic = { code: string; message: string; agentId?: string };
type Liveness = { status: 'alive' | 'dead' | 'unknown'; reason: string };
type ClockOptions = { deadline?: number; clock?: () => number };
// deadline is absolute performance.now() time, never Unix milliseconds.
type Paths = {
  stateDir: string; agentsPath: string; lockPath: string; reclaimPath: string;
};
type ProcessRow = {
  pid: number; ppid: number; comm: string;
  tty: true | string | null; starttime: string | null; state: string | null;
};
type ProcessOps = {
  recordOf(pid: number, options?: ClockOptions): ProcessRow | null;
  ancestors(pid: number, options?: ClockOptions): ProcessRow[];
  handleOf(pid: number, options?: ClockOptions): Handle | null;
  probe(handle: Handle | null, options?: ClockOptions): Liveness;
  executableOf(pid: number, options?: ClockOptions): string;
  argvOf(pid: number, options?: ClockOptions): string[];
};
type Adapter = {
  events: Readonly<Record<string, { kind: Event['kind']; level: State | null }>>;
  stateForEvent(nativeEvent: string): State | null;
  reduceState(level: State | null, previous?: State | null,
    context?: { background?: { agents: number; other: number } }): State | null;
  backgroundOf?(data: Record<string, unknown>, nativeEvent: string): { agents: number; other: number } | null | undefined; // Claude Code only
  nativeFields?(data: Record<string, unknown>, nativeEvent: string): Record<string, unknown>;
  failureExitCode?: 0 | 1;
  resolveSessionPid(options?: { startPid?: number; ancestors?: (pid: number) => ProcessRow[];
    executableOf?: (pid: number) => string; argvOf?: (pid: number) => string[] }): number | null;
  resolveTerminalPid(options?: { startPid?: number; ancestors?: (pid: number) => ProcessRow[];
    executableOf?: (pid: number) => string; argvOf?: (pid: number) => string[] }): number | null;
};
type ReadOptions = ClockOptions & { paths?: Paths; processOps?: ProcessOps };
type MutationOptions = ReadOptions & {
  now?: () => number; uuid?: () => string;
  gitContext?: (cwd: string, options: ClockOptions) => Promise<{
    repoRoot: string | null; remote: string | null;
  }>;
  resolveSessionPid?: (adapter: Adapter) => number | null;
  agyAppDataDir?: string | null;
  env?: NodeJS.ProcessEnv;
  importSqlite?: () => Promise<typeof import('node:sqlite')>;
};
type MutationResult = {
  snapshot: Snapshot | null; changed: boolean; reaped: string[];
  diagnostics: Diagnostic[];
};
type Listing = {
  snapshot: Snapshot | null;
  liveness: Record<string, Liveness>;
};

type WhoamiOptions = ClockOptions & {
  env?: Record<string, string | undefined>; processOps?: ProcessOps; paths?: Paths;
  startPid?: number; platform?: string; readRaw?: () => Buffer;
  readRegistry?: () => Promise<Snapshot | null>;
};
// WhoamiResult is the schema-1 calling-session result described below.

// R1 named root exports (src/index.js):
STATES: readonly State[];
paths(env?: Record<string, string | undefined>): Paths;
adapterFor(harness: ActiveHarness): Adapter;
normalizeEvent(harness: ActiveHarness, nativeEvent: string, raw: string | Buffer): Event;
normalizeHookEvent(harness: ActiveHarness, nativeEvent: string, raw: string | Buffer, options: { invokingCwd: string }): HookEvent;
registryEventFor(event: HookEvent): Event | null;
projectEnvelope(event: HookEvent, subscriber: Subscriber, registry: RegistryAccess): SubscriberEnvelope;
readNativeInput(stream: NodeJS.ReadableStream, options?: ClockOptions): Promise<Buffer>;
createProcessOps(options?: {
  platform?: 'linux' | 'darwin';
  readText?: (path: string) => string;
  runPs?: (args: string[], options: ClockOptions) => string;
  kill?: (pid: number, signal: number) => void;
  hostname?: () => string;
}): ProcessOps;
readSnapshot(options?: ReadOptions): Promise<Snapshot | null>;
readSnapshotFor(position: { generation: string }, options?: ReadOptions): Promise<Snapshot | null>; // current snapshot under the lock when its generation matches, else null
listAgents(options?: ReadOptions): Promise<Listing>;
applyEvent(event: Event, options?: MutationOptions): Promise<MutationResult>;
reapRegistry(options?: ReadOptions): Promise<MutationResult>;

// R2 named root exports (src/index.js):
CONTEXT_LIMIT: 10000;
parseReply(output: string, options?: { limit?: number }): Reply;
validateSubscribers(value: unknown): SubscriberConfig;
loadSubscribers(request: { subscribersPath: string; [key: string]: unknown }): Promise<SubscriberConfig>;
matchSubscribers(config: SubscriberConfig, event: HookEvent): Subscriber[];
budgetFor(options: { harness?: ActiveHarness; nativeEvent?: string; outerMs?: number }): Budget;
checkBudget(config: SubscriberConfig, budget: Budget, scope: { harness?: ActiveHarness; kind: string; nativeEvent?: string }): Subscriber[];
dispatchHook(request: { subscribersPath: string; harness: ActiveHarness; nativeEvent: string; input: NodeJS.ReadableStream; outerMs?: number }, deps?): Promise<HookResult>;
reconcile(request: { subscribersPath: string; outerMs?: number }, deps?): Promise<{ result: MutationResult; diagnostics: string[] }>;

// R3 named root exports (src/index.js):
withLock<T>(lockPath: string, fn: (assertHeld: () => Promise<void>) => T | Promise<T>, options?: ClockOptions & {
  processOps?: ProcessOps; sleep?: (ms: number) => Promise<void>; io?: typeof import('node:fs/promises');
}): Promise<{ value: T; cleanupError: (Error & { code: string | number | undefined }) | null }>;
validateHandle(value: unknown): Handle;
parsePayload(raw: string | Buffer, nativeEvent: string): Record<string, any>;
whoami(options?: WhoamiOptions): Promise<WhoamiResult>;

// R4 named root exports (src/index.js):
parseNoticeReply(text: string, options?: { limit?: number }): { context?: string };
combineContext(guardContexts: string[], noticeContexts: string[], options?: { limit?: number; optional?: { name: string; context: string }[] }): { context?: string; dropped: number[]; optionalDropped: string[] };
```

`normalizeEvent` and `applyEvent` keep the schema-1 registry `Event`. Subscribers receive the schema-2 `HookEvent` instead: `normalizeHookEvent` decodes every event an adapter's `hookEvents` table lists, `registryEventFor` returns the registry `Event` an event publishes (or `null` for policy metadata such as `PostToolUse`) and accepts only an object `normalizeHookEvent` returned, and `projectEnvelope` builds one subscriber's stdin. `HookEvent`, `Fact`, `RegistryAccess` and `SubscriberEnvelope` are defined in [adapters.md](adapters.md#hook-events).

Subscriber configuration is schema 3 (`SubscriberConfig = { schema: 3, searchPath, subscribers }`, [adapters.md](adapters.md#subscriber-configuration)). `validateSubscribers` and `loadSubscribers` reject a schema-1 or schema-2 file with `INVALID_CONFIG` before any subscriber runs; there is no translation and no default list. To migrate a schema-2 file: set `"schema": 3` and add `"searchPath"`, naming in search order the directories of the subscriber commands, of their `#!/usr/bin/env` interpreters and of the helpers they run by name. The envelope subscribers read stays schema 2, so their commands do not change. A schema-1 file needs its earlier migration too: add `"registry": "snapshot"` to each observer that reads `$STATE/agents.json` and `"registry": "occurrence"` to each that does not; move a Codex `SubagentStop` subscriber from `turn-end` to `child-stop` and a Codex `SubagentStart` subscriber from `session-start` to `child-start`; write `argv[0]` as a basename; and read guard input from the schema-2 envelope (`event.private.toolInput`, `event.private.command`, `event.facts.stopHookActive`, `event.identity.value.agentId`). An installed relay keeps the configuration it was installed with until a separately authorized cutover replaces both together.

Defaults resolve once at operation entry: `paths` from environment, fresh process provider, `clock = performance.now`, `now = Date.now`, `uuid = randomUUID`. Registry operations use `deadline = clock() + 12000`. `deadline` is monotonic absolute time, not Unix milliseconds; nested work shares it. Process and Git subprocesses use at most two seconds and remaining deadline, bounded output, and `SIGKILL` on timeout. `readNativeInput` accepts at most 4 MiB and requires EOF within `min(caller deadline, clock() + 5000)`, with fatal UTF-8 decoding, rejecting partial input on errors or expiry. OS stalls can exceed userspace bounds; no timeout releases another live writer's lock or interrupts an active transaction callback.

`withLock` serializes holders; not a store transaction. It neither reads nor
publishes store state. Each holder is identified by its qualified process handle;
confirmed-dead holders are reclaimed using the [lock protocol](registry.md#lock-protocol-and-stale-lock-reclamation).
The lock path's parent directory must be private, like the registry directory.
It returns the callback's `value` and a `cleanupError` (`null` on clean release).
The callback may await `assertHeld()` before an operation that needs the lock.
If the check detects a missing or replaced token, it throws `LOCK_OWNERSHIP_LOST`
and `withLock` leaves the lock path alone. A callback failure is thrown.
Independent callback and cleanup failures are preserved in an `AggregateError`.
Acquisition throws `LOCK_TIMEOUT` at the deadline for a live holder and
`LOCK_IDENTITY_UNKNOWN` if the caller's own handle
cannot be established or the contending holder remains unknown at the deadline.
Malformed lock tokens and abandoned reclaim guards require operator repair
(`LOCK_REPAIR_REQUIRED`); cleanup and ownership failures retain their lock codes.

`validateHandle` returns a frozen valid [process handle](registry.md#state-layout-and-agentsjson),
or throws `INVALID_INPUT`. This public input boundary freezes the normalized
handle and translates internal schema validation failures; relay's internal
registry validator retains its `INVALID_SCHEMA` contract. `parsePayload` validates a native hook payload's common
fields: fatal UTF-8 JSON object decoding, nonempty `session_id`, absolute `cwd`,
matching event name when supplied, and `tool_name`/`tool_input` for `PreToolUse`.
It shares `readNativeInput`'s 4 MiB limit (`INPUT_TOO_LARGE`) and rejects malformed
input with `INVALID_INPUT`.

`whoami`, `withLock`, `validateHandle` and `parsePayload` remain released API. transponder is no longer a planned consumer of them for an inbox store of its own, because it reads the inbox through `relay/inbox-client`.

`parseNoticeReply` and `combineContext` are the notice reply rules dispatch applies ([adapters.md](adapters.md#notice-protocol)), exported so a bridge that runs notices outside `relay hook` parses and combines them identically. `parseReply` is the guard parser and refuses a notice reply. Both functions count `limit` (default `CONTEXT_LIMIT`) in JavaScript string length (UTF-16 code units). `parseNoticeReply` takes the stdout of a notice that exited `0` within its bounds, decoded as UTF-8; the process rules (exit status, timeout, output overflow, containment) stay with the caller, as the [notice protocol](adapters.md#notice-protocol) states. It accepts a JSON value, with surrounding whitespace allowed, that is exactly `{}` (returning `{}`) or `{"context": text}` with text that is neither empty nor whitespace only and at most `limit` long; anything else, including invalid JSON, throws `INVALID_REPLY`. `combineContext` joins guard contexts, then notice contexts, each in the order given, with newlines under `limit`: guard contexts that together exceed it throw `UNSUPPORTED_REPLY`, and a notice context that no longer fits is skipped whole, its index into `noticeContexts` listed in `dropped`. Optional presenter contexts (`optional`, from `addressed-delivery` guards) come last as one list: when they do not all fit after the guard and notice contexts, the whole list is skipped and every name is listed in `optionalDropped`, never thrown. `context` is absent when nothing was kept.

`whoami()` resolves to the same schema-1 result as the CLI for `resolved`,
`outside` and `unresolved`. Where the CLI returns `failed` and exits 1, the API
throws an error with `code`, `message`, `native`, `nativeSource` and `nativeSession`;
its codes and evidence fields follow the [calling-session contract](#calling-session-relay-whoami).
`env`, `processOps`, `paths`, `clock` and `deadline` support callers and tests;
the clock and absolute deadline pass to the default registry read. `startPid`,
`platform`, `readRaw` and a zero-argument `readRegistry` provide identity test seams.
An injected `readRegistry` owns its own read options.

### Inbox client

`relay/inbox-client` connects a program outside relay to the inbox of a running `relay serve`. It exports exactly three names. The operations, entry shape, error classes and unknown-outcome rule are in [questions.md](questions.md#public-inbox-protocol), as are `Message`, `Surface` and `Presence`. `PublicQuestionEntry` is that document's `QuestionEntry` in the public view, and `PublicEntry` is either that or a `NoticeEntry`.

```ts
INBOX_PROTOCOLS: readonly number[];   // [1]
connectInbox(options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal;
  protocols?: readonly number[] }): Promise<InboxConnection>;
replyMessage(entry: PublicQuestionEntry, kind: 'answer' | 'defer', surface: Surface,
  body: Record<string, unknown>, options?: { id?: string; now?: number }): Message;

type InboxConnection = {
  protocol: number; schema: number; relay: string;
  list(selection?: { since?: number; states?: string[] }): Promise<Reply<{ seq: number; entries: PublicEntry[] }>>;
  get(id: string): Promise<Reply<{ entry: PublicEntry }>>;
  watch(since: number, onEvent: (event: { type: 'entry'; entry: PublicEntry }
    | { type: 'presence'; presence: Presence }) => void): Promise<Reply<{ seq: number }>>;
  answer(message: Message): Promise<Reply<{ entry: PublicQuestionEntry }>>;
  defer(message: Message): Promise<Reply<{ entry: PublicQuestionEntry }>>;
  presence(): Promise<Reply<{ presence: Presence }>>;
  setPresence(mode: 'here' | 'away'): Promise<Reply<{ presence: Presence }>>;
  closed: Promise<void>;
  close(): void;
};
type Reply<T> = ({ ok: true } & T) | Refusal | Failure;
type Refusal = { ok: false; error: { code: string; message: string }; entry: PublicEntry | null;
  answer?: Message; revision?: string };
type Failure = { ok: false; error: { code: string; message: string } };   // request error or service fault
```

`connectInbox` finds the socket from `env` (default `process.env`) as `relay serve` does: `RELAY_STATE_DIR`, else `$XDG_STATE_HOME/relay`, else `~/.local/state/relay`. It connects, sends `hello` and resolves only once that succeeds. `protocols` names the versions the caller was written for, all of `INBOX_PROTOCOLS` by default; pin it so that a later relay cannot negotiate a version the caller does not know. `signal` closes the connection whenever it aborts, during negotiation or after; one that has already aborted opens none. `connectInbox` never starts a service and never writes under the state directory. It rejects, closing any socket it opened, with one of these codes:

| Code | Meaning |
| --- | --- |
| `SERVE_UNAVAILABLE` | No service is listening, `signal` had already aborted, or the connection closed before `hello` was answered. |
| `UNSUPPORTED_PROTOCOL` | Negotiation failed. The error carries `supported` when the service reported it, and omits it when the service predates `hello`. |
| `INVALID_INPUT` | The state directory is not absolute, or `protocols` is not a non-empty subset of `INBOX_PROTOCOLS`. |
| `INVALID_CONFIG` | The platform cannot use the socket path. |
| `INVALID_REPLY` | The reply to `hello` is malformed, or is an error that `hello` does not define. |

An operation resolves with whatever the service replied, `ok: false` included. It rejects only when the transport fails: `SERVE_UNAVAILABLE` when the connection closes with the request outstanding, `INVALID_REPLY` on a malformed line. After a rejected `answer`, `defer` or `setPresence` the change may still have been saved. A closed connection is not reopened; connect again. `watch` delivers the replayed entries through `onEvent` before it resolves. One connection holds one watch: a second is refused with `INVALID_REQUEST`, and closing the connection ends the watch. Operations are sent in the order they are called, except that a `watch` issued while another is in flight is sent only once that one has been answered, so a refused watch's `onEvent` hears nothing; operations called meanwhile go first.

`replyMessage` builds the message that answers or defers a question entry, validated and normalized: `surface` replaces any `surface` in `body`, and unknown body fields are dropped. It throws `INVALID_MESSAGE` for a body the schema refuses, `NOT_A_QUESTION` for a notice entry, and `INVALID_INPUT` for a `kind` other than `answer` or `defer`.

A consumer selects a relay artifact with a git dependency on a release tag that carries these exports, `git+https://github.com/khughitt/relay.git#v<version>`; its lockfile records the commit.

### Subscriber commands

`hook`, `reap` and `install` require `--subscribers FILE`. Update flagless calls and reinstall hooks before switching releases. Use a separate file for the new release and keep the prior pair for rollback. For deliberate registry-only operation use `{"schema":3,"searchPath":[],"subscribers":[]}`. Active producers are Claude Code, Codex, agy and pi. Remove OpenCode selectors from new files. A wildcard selects active producers only. `integrations/pi` no longer has a default export, so it does not work as a pi extension by itself: a host extension calls its named `bind` ([pi wrapper](adapters.md#pi-translation-rules)). Process identity, stored rows and interaction messages retain their own vocabulary.

A well-formed historical `opencode` event still passes schema validation. `applyEvent` rejects it with `UNSUPPORTED_HARNESS` at adapter selection before changing the registry. Malformed events fail validation with `INVALID_SCHEMA`.

`loadSubscribers` requires a plain object with its own absolute, NUL-free `subscribersPath`. It ignores extra keys, including `configDir`. It checks the actual parent and file with `lstat` for current ownership, directory mode 0700 and regular file mode 0600. Missing, unreadable, symlinked or malformed inputs reject the promise with `INVALID_CONFIG`. `paths(env)` selects only registry state and ignores `XDG_CONFIG_HOME`.

`dispatchHook` validates the same path before invoking any loader. For a known event, an invalid path produces the native failure reply with `INVALID_CONFIG`. A request missing a string `harness` or `nativeEvent` returns empty stdout, an `INVALID_CONFIG` diagnostic and exit code 1. Named unsupported routes retain their harness or event diagnostic. Invalid CLI syntax exits 2 before dispatch, with the bounded retry escape preserved for recognizable Stop calls. `reconcile` uses injected paths or resolves state from the injected environment, with a default outer limit of 30000 ms. Invalid requests and file failures prevent pruning and observer delivery. Bounded child recovery still runs and attaches diagnostics to `error.recovery`. Direct `reapRegistry` remains independent of subscribers.

A subscriber's `argv[0]` is a command basename, found only in the directories the subscriber file's `searchPath` lists ([adapters.md](adapters.md#subscriber-configuration)). Nothing in the lookup reads `PATH`, the event cwd or the invoking cwd, so the same file selects the same command from every working directory (`src/executable.js`).

Relay tries `<directory>/<argv[0]>` for each entry in order. An absent candidate (a missing directory included) advances the search. A candidate that is present but is not an executable regular file, or that cannot be inspected, is `EXECUTABLE_UNUSABLE` and ends it, even when a later entry holds a good copy. Exhausting the list is `EXECUTABLE_NOT_FOUND`, and each filesystem step is bounded by the dispatch's work deadline (`DEADLINE_EXCEEDED`). A directory or a candidate may be a symlink, whatever it leads to. Relay executes the candidate's absolute path with the remaining arguments literally, in the event cwd, with the hook environment except `PATH`, which is the list joined with `:`, whether or not the hook process had a `PATH`. An `#!/usr/bin/env node` script and a helper a subscriber runs by name are therefore found where relay itself looks, so the host lists the interpreters' and helpers' directories too. Failure diagnostics name the subscriber, event, candidate and resolved real path, never argv or input.

What the list does not do:

- It names directories, not bytes. Whoever can write a listed directory, or the file a listed symlink points to, chooses what runs. Listing a directory inside a checkout trusts that checkout from everywhere.
- Relay checks the shape of the entries, not their ownership, mode or contents. A listed directory that does not exist on a host is passed over.
- An edit to the list changes the subscriber file's digest, so the routes need requalifying, as after any edit of that file.
- Other variables that steer an interpreter or loader (`NODE_OPTIONS`, `PYTHONPATH`, `BASH_ENV`, `LD_PRELOAD`) are inherited.
- Relay's own `git` call for registry identity uses the inherited `PATH`. It is not a subscriber and decides no guard's reply.

An event cwd that relay cannot use runs no subscriber; relay never substitutes another directory. A cwd that is missing or not a directory fails each subscriber's spawn (status `spawn-failed`, carried in the role's own diagnostic: `GUARD_FAILED`, `NOTICE_FAILED` or `SUBSCRIBER_FAILED`). Each subscriber then fails under its role's rule: a guard's failure is infrastructure, and a notice contributes nothing, so a notice that would report the unusable directory never reaches the harness. Repository identity for the registry fails the same way (`GIT_ERROR`).

### Subscriber output and private input

Notices and guards omitting `privateFields` receive every applicable private field, while guards declaring `privateFields` (including `[]`) and observers receive only their selected keys; relay never forwards the raw stderr of any guard (including one declaring `privateFields: []`), notice, or private-field observer, nor any malformed stdout, into its diagnostics or replies. It reports bounded metadata instead: subscriber, event, stable code, elapsed time and the selected executable. An ordinary observer's stderr lines are still forwarded. Diagnostics are capped at 64 KiB in aggregate. Valid reply text is intentionally returned: a guard's denial `reason` and a guard's or notice's `context` are trusted policy output, and relay cannot detect secrets in them.

Policy owners migrating from the schema-1 envelope: a guard that explained a denial on stderr must put that explanation in its reply's `reason`; informational text for the model belongs in a valid `context`. Neither is a place to echo private input to restore debugging.

### Subscriber containment

Each dispatch has at most one supervisor, a Node process (`src/supervisor-process.js`, driven by the client in `src/child-supervisor.js`) awaited by the dispatcher and shared by every guard, notice and observer of that dispatch. So that its startup overlaps relay's own, `relay hook` starts it before loading the dispatch modules whenever the named subscriber file, read raw and bounded (64 KiB, JSON only, no policy decision taken from it), lists a subscriber admitting this harness; the supervisor holds a provisional absolute deadline (the outer timeout, capped at 60 s) until the dispatcher's init frame, which may only shorten it. A dispatch that then admits no subscriber releases it unused before replying, with no record; a file listing no subscriber for this harness starts none. The supervisor receives a private control pipe (fd 3) and answers on a separate result pipe (fd 4), with newline-delimited JSON frames bound to a per-dispatch nonce and a strictly increasing invocation number; it rejects a concurrent or replayed run. The supervisor leads its own process group and session, apart from the dispatcher's, so a signal sent to the dispatcher's whole group does not reach it. Each subscriber likewise leads its own process group and session (both Node's `detached: true`, never `unref()`); its supported descendants inherit that group. A run's result means its whole group is gone: on normal exit, timeout or output overflow the supervisor closes the subscriber's stdin, sends `SIGTERM` to the verified group, waits 100 ms, sends `SIGKILL` to what remains, and waits for every member, zombies included, within a 500 ms cleanup reserve. Only then does it reply or start the next subscriber. A subscriber that exits while a descendant still holds its pipes is therefore not reported until that descendant is gone.

A group is signalled only after a fresh scan shows it is still this invocation's: no member other than the recorded leader holds the leader's pid, and every member started no earlier than the leader. A group failing that check is reported `CONTAINMENT_FAILED`, never signalled. The remaining assumption is that pids do not wrap within the cleanup window. Group membership is read from `/proc`, so on other platforms a subscriber whose descendants outlive it reports `CONTAINMENT_FAILED`; Darwin containment is unqualified.

The supervisor stops admissions and contains its active group when its control pipe closes (which a `SIGKILL` of the dispatcher's process group, Codex's hook timeout, causes), when the dispatcher is verified dead, when the native session is verified dead, or at its own absolute deadline (the dispatch deadline plus the cleanup reserve, carried as monotonic nanoseconds), whichever comes first. The native session handle is optional: when ancestry is missing or unreadable the dispatch reports one `SESSION_HANDLE_UNAVAILABLE` diagnostic, admits subscribers normally, and relies on pipe loss and the deadline. If the supervisor dies while a subscriber runs, the living dispatcher contains the acknowledged group with the same identity checks and admits nothing further. A guard whose group was not contained fails as infrastructure (`CONTAINMENT_FAILED`); an observer's is a diagnostic.

Each supervisor keeps one private ownership record, `$STATE/children/<nonce>.json` (mode 0600 in a 0700 directory), naming the host, boot, dispatcher, supervisor and session handles, the phase (`idle`, `spawn-pending`, `active`, `incident`), the active child and its group, and the deadline, never argv or input. The record is written before each spawn and removed after a clean close. It is recovery evidence, not part of live containment: when it cannot be written, runs proceed and the dispatch reports `RECORD_UNAVAILABLE`. Only `relay reap` inspects records, after reconciliation and even when reconciliation fails: at most 128 records or 512 KiB within a 500 ms scan bound, resuming from `$STATE/children/.cursor` on the next reap. It removes a record only when everything it names is verified gone, and reports every other record (spawn-pending, live, unverified, malformed, or naming a surviving group) as `CLEANUP_INCIDENT`. Recovery never signals any process, not even a verified survivor after a supervisor was killed: that is an operator action. No persistent monitor, timer or service exists.

The supported subscriber model excludes `setsid`/`setpgid`, daemonizing, service-manager or IPC launches and attacks on the supervisor: process groups cannot contain a descendant that leaves its group, and the tests prove only the supported model.

### Route qualification exports

`relay/qualification` validates the schema-2 HookQualification record and admits routes against it; the record, the merge and the admission rules are in [adapters.md](adapters.md#route-qualification). Every refusal is an `Error` with `code` `INVALID_QUALIFICATION` (the record or a block is invalid) or `UNQUALIFIED_ROUTE` (a route lacks proof; the message names the route and the missing proof).

```ts
type Role = 'guard' | 'notice' | 'observer' | 'registry';
type Route = { event: string; role: Role; outerMs: number };          // event: a binding name (SessionStart, Notification:idle_prompt)
type QualificationTarget = { harness: string; version: string;        // the installed harness version
  mode: string; platform: string;                                      // the explicit session mode; process.platform
  relayCommit: string | null; configDigest: string };                  // the installed relay's commit; sha256 of the subscriber file
type MergedQualification = { harness: string; build: BuildEntry[]; cells: ContractObservation[] };
type ResolvedCheck = { status: 'passed' | 'not-applicable'; provenance: 'observed' | 'carried'; from: { version: string; at: string } };
type AdmittedRoute = Route & { cases: string[];                       // the matcher cases the resolved selection observed
  contextLimit: number | null; checks: Record<string, ResolvedCheck> };
type QualificationGap = { check: string;                              // a BUILD_CHECKS or CONTRACT_CHECKS name
  code: 'missing' | 'unknown' | 'drift' | 'not-passed' | 'not-observed' | 'budget' | 'cases' | 'context-limit';
  reason: string; owner?: string };                                    // owner: the open task the evidence names

parseQualification(text: string): HookQualification;                  // JSON text; refuses schema 1 with its migration
validateQualification(value: unknown): HookQualification;
parseContractBlock(harness: string, value: unknown, where?: string): ContractBlock;
mergeQualification(record: HookQualification, observations: ContractBlock[]): MergedQualification;
requiredRoutes(options: { harness: string; subscribers: Subscribers; bindings: Binding[] }): Route[];
qualifyRoutes(options: { harness: string; qualification: MergedQualification; routes: Route[];
  target: QualificationTarget }): { routes: AdmittedRoute[]; warnings: string[] };
qualifyInstall(options: { harness: string; subscribers: Subscribers; bindings: Binding[];
  qualification: HookQualification | null; observations?: ContractBlock[];
  target: QualificationTarget }): { events: string[]; routes: AdmittedRoute[]; warnings: string[] };
qualifyBinding(merged: MergedQualification, route: Route, target: QualificationTarget): AdmittedRoute;
routeGaps(merged: MergedQualification, route: Route, target: QualificationTarget):
  { gaps: QualificationGap[]; cases: string[]; admitted: AdmittedRoute | null; warnings: string[] };
applicableChecks(harness: string, route: { event: string; role: string }): string[];
compareVersions(a: string, b: string): number;                         // dotted decimal, segment by segment; negative when a is earlier
// BUILD_CHECKS, CONTRACT_CHECKS, QUALIFICATION_CHECKS, BUILD_STATUSES, CONTRACT_STATUSES, QUALIFICATION_ROLES: frozen string arrays
```

`qualifyInstall` is `requiredRoutes` followed by `qualifyRoutes` over `mergeQualification(qualification, observations)`; a `null` qualification refuses with `UNQUALIFIED_ROUTE`. `qualifyRoutes` serves a consumer that names its routes itself, for example routes another relay runtime's `requiredRoutes` returned: it takes the merged record, refuses a missing target (`INVALID_CONFIG`) or a record for another harness, admits every route or throws on the first that fails, and returns one warning per route admitted on a carried check, the same text `relay install` prints. `routeGaps` lists every missing proof of one route instead of stopping at the first, for a consumer that plans work: `qualifyBinding` is `routeGaps` followed by a throw of `gaps[0]`, so the two cannot disagree. Gaps come in the order admission refuses: the build entry, the contract checks, the retry flag, the build route's checks, its latency budget and cases, and the context limit. The codes are:

| Code | The proof |
| --- | --- |
| `missing` | does not exist: no build entry or build route (one gap per build check the route needs, with one shared reason), no contract observation at this or an earlier version, or latency evidence that names no host or no budget |
| `unknown` | a contract run could not establish it |
| `drift` | a contract run observed it to fail |
| `not-passed` | the build route's result for the check is not `passed` |
| `not-observed` | `retryFlag` is carried or not applicable where the installed version must show it |
| `budget` | latency was measured at an outer budget above the binding's |
| `cases` | latency leaves out a matcher case selection observed |
| `context-limit` | the native context limit is absent or below relay's |

A check that rests on a missing observation is not judged until that observation exists: with no selection, uncovered latency cases are not reported, and with no delivery, neither is the context limit. `cases` names the matcher cases selection observed, empty when it has none. `admitted` is the qualified route, or `null` when there is any gap. `warnings` holds the carried-check warning, also for a route that has gaps, where it leaves out checks that are themselves gaps. A target for another harness is refused, not reported.

A consumer builds the merged record from three sources: the committed record, the probing host's shared observations file, and the host store, in that order (later sources win ties):

```js
import { mergeQualification, parseQualification, qualifyRoutes } from 'relay/qualification';
import { readContractObservations, readSharedObservations, storePath } from 'relay/qualification/store';
const merged = mergeQualification(parseQualification(recordText),
  [...await readSharedObservations(sharedFile, harness), ...await readContractObservations(storePath(harness), harness)]);
const { routes, warnings } = qualifyRoutes({ harness, qualification: merged, routes: named, target });
```

`relay/qualification/store` reads and writes the host contract store: one JSON file per harness at `storePath(harness, env = process.env)`, which is relay's state directory (`RELAY_STATE_DIR`, or `$XDG_STATE_HOME/relay`, by default `~/.local/state/relay`) followed by `qualification/<harness>.json`. The store is private (a 0600 file in a 0700 directory owned by the user) and never committed to a repository.

```ts
type ContractStore = { schema: 1; harness: string;
  observations: { attempt: string; at: string; block: ContractBlock }[];    // contract probe results, append-only
  attempts: Record<string, Record<string, object[]>>;                       // version -> mode -> the probe's attempts
  resets: { version: string; mode: string; at: string; authority: string; by: string; attempts: string[] }[]; // append-only
  alarms: object[];                                                           // the probe's drift and cannot-run alarms
  cutovers: { target: string; artifact: string; recoveryCommand: string; at: string }[] }; // append-only

storePath(harness: string, env?: Record<string, string | undefined>): string;
readStore(file: string, harness: string): Promise<ContractStore>;           // an absent directory or file reads as empty
readContractObservations(file: string, harness: string): Promise<ContractBlock[]>; // every observation's block, oldest first
validateStore(value: unknown, harness: string): ContractStore;
updateStore(file: string, harness: string, mutate: (store: ContractStore) => ContractStore, lockOptions?): Promise<ContractStore>;
appendObservation(file: string, harness: string, observation: { attempt: string; at: string; block: ContractBlock }): Promise<ContractStore>;
recordCutovers(file: string, harness: string, cutovers: ContractStore['cutovers']): Promise<ContractStore>;
```

`updateStore` reads, changes and writes the whole store under `<file>.lock`, flushing the file and its directory entry before releasing the lock; `mutate` receives a private copy, and a change or removal of an existing observation, reset or cutover refuses. A store that fails validation is `INVALID_STORE`; a store that is not private, or cannot be read or written, is `IO_ERROR`.

The same export reads and writes the **shared observations file**, one per harness, which the platform's probing host promotes its store's observations into so that every other host's admission can read them ([adapters.md](adapters.md#route-qualification)). Its writer is declared by the operator in `probing-hosts.json` (`DECLARATION`) in the same directory:

```ts
type SharedObservations = { schema: 1; harness: string;
  observations: { attempt: string; at: string; block: ContractBlock }[] };   // the store's own entries, attempt ids unique
type WriterDeclaration = { schema: 1; writers: { harness: string; platform: string; host: string }[] }; // at most one host per harness

readSharedObservations(file: string, harness: string): Promise<ContractBlock[]>; // an absent file reads as empty
readWriterDeclaration(file: string): Promise<WriterDeclaration>;
promoteObservations(options: { target: string; harness: string; platform: string; host: string;
  observations: { attempt: string; at: string; block: ContractBlock }[]; lock: string }): Promise<{ added: number; total: number }>;
```

`promoteObservations` reads the declaration beside `target` first and refuses before reading or writing `target`, whether or not it exists: `UNDECLARED_WRITER` when the declaration is missing or unreadable or names no writer for the harness, `NOT_DECLARED_WRITER` when it names another host or platform (`host` is compared with the node name, `platform` with `process.platform`), and `INVALID_DECLARATION` when it fails validation, including when it names more than one host for one harness. Then, under `lock` (a host-local path; the probe uses `<store>.promote.lock`), it appends each observation whose attempt id the file lacks and replaces the file through a temporary sibling and a rename, flushing both and the directory, with the mode of a new file in that directory. A missing target is created; the declaration is never created or edited. An observation whose block is for another platform, or an attempt id already present with different content, refuses with `INVALID_STORE`, as does a shared file that fails validation or is for another harness.

## CLI

Registry, hook dispatch, installation, and model commands:

- `relay list`
- `relay whoami`
- `relay reap [--outer-ms N] --subscribers FILE`
- `relay hook --harness NAME [--outer-ms N] --subscribers FILE EVENT` (`NAME` may be `agy` or `pi`; both `install` and `ask` refuse them)
- `relay install --harness NAME --subscribers FILE --target FILE [--qualification FILE --session-mode MODE [--observations FILE]] [--event NAME]... [--evidence FILE] [--retire familiar] [--with ask] [--node PATH] [--apply --artifact FILE]`
- `relay pairs --harness claude-code|codex --target FILE`
- `relay rollback --artifact FILE`
- `relay model --harness codex|agy` (answers and reasons: [adapters.md](adapters.md#model-resolution); Codex answers carry `source.nearest` and may report `unbound-call`)
- `relay --help`, `relay help [<command>]`, `relay <command> --help`, and `relay --version`

Interaction commands use `relay serve` over `$STATE/serve.sock` (see [questions.md](questions.md)).
`inbox ask`, `addressed submit`, `addressed answer` and `peer send` accept regular
files up to 1 MiB. The same byte limit applies to stdin where `--file -` is
supported. Oversized input reports `INPUT_TOO_LARGE` before connecting.

| Command | Contract |
| --- | --- |
| `relay serve` | Foreground service; `SIGTERM`/`SIGINT` drains active work and exits. `serve.sock` must fit the platform's Unix socket path limit (107 UTF-8 bytes on Linux, 103 on Darwin); serve (before its lock or inbox) and every client (before connecting) refuse a longer path with `INVALID_CONFIG`, naming the path, its length, and the remedy (a shorter `RELAY_STATE_DIR` or `XDG_STATE_HOME`). Other platforms refuse with `INVALID_CONFIG`, since no limit is known for them. |
| `relay ask --harness claude-code [--handback] PreToolUse\|PostToolUse` | Hook route; strict option order; exits `0` on runtime failures (stdout is the hook reply; runtime errors diagnose on stderr and pass through) and exits `2` on argv usage errors. |
| `relay inbox list [--since SEQ]` | List current entries plus terminal entries changed after the sequence. |
| `relay inbox ask --file PATH` | Validate and post one detached question envelope from a UTF-8 JSON file, print the saved entry, and exit without waiting. |
| `relay inbox take ID` | Consume a detached answered/undeliverable question; repeated take returns its consumed entry unchanged. |
| `relay inbox show ID` | Full entry and history. |
| `relay inbox answer ID ITEM=VALUE... [--surface cli\|terminal]` | Supply every item's value (`ITEM=true`/`false`, `ITEM=o1`, `ITEM=o1,o2`, `ITEM=other:text`, `ITEM=text:text`). Surface defaults to `cli`; `terminal` records an answer relayed through the session. |
| `relay inbox answer ID --decline [--surface cli\|terminal]` | Decline, with no values. |
| `relay inbox defer ID` / `relay inbox withdraw ID [--reason user\|asker]` | Defer to desktop/native UI, or withdraw (default `user`). Asker withdrawal uses the question's agent as sender and the user as recipient. |
| `relay peer open TASK` | Open a run on a task, with this session as lead. Claude Code, Codex, agy and pi sessions can hold a role ([questions.md](questions.md#peer-runs)). Repeating it returns the same run; another live session's run is refused with `RUN_EXISTS`. |
| `relay peer join TASK` | Join the task's run as its reviewer. The first other session to join holds the role for the life of the run (`ROLE_TAKEN`). |
| `relay peer send TASK --file PATH [--id UUID]` | Send the peer up to 2,000 characters from a file, or `-` for standard input. The sender is the calling session. Repeating a send with the same `--id` and text saves it once. |
| `relay peer wait TASK [--timeout-ms N]` | Block until the peer's next unread message (or, for the lead, the join), print it and exit 0. Other endings: 3 run closed or expired, 4 peer confirmed dead, 5 timeout. Default 25 minutes, below the limit a harness puts on one background command by default. The current run's saved messages are delivered before any ending. Run one wait per session at a time. |
| `relay peer show TASK` | The task's run and who holds each role. Any caller may look. |
| `relay peer close TASK [--reason TEXT]` | End the run for both sides. A member may, and so may the user from a terminal outside any agent session (`NO_SESSION` for an agent's detached process). |
| `relay presence [here\|away]` | Read/set durable presence; `here` is the initial default. |
| `relay install --harness claude-code --subscribers FILE --target FILE --evidence FILE --with ask [--qualification FILE --session-mode MODE] [--apply --artifact FILE]` | Plan/apply the evidence-gated route. Without `--qualification` (and without `--event`) it writes the ask route alone and leaves every dispatch entry as it was; with it, beside the qualified dispatch routes. A full Claude install (no `--event`) reconciles the route: without `--with ask` it removes relay's own `ask` entries. An install of selected events leaves every `ask` entry as it was unless `--with ask` names the route. |

A Claude Code or Codex `install` writes dispatch bindings only for routes its `--qualification` HookQualification record admits (a Claude Code `--with ask` install with no `--qualification` and no `--event` writes no dispatch binding) ([adapters.md](adapters.md#route-qualification)); without a record, or when any route a selected binding installs is not admitted, it exits `1` with `UNQUALIFIED_ROUTE` naming the route and the missing proof, before writing anything. Admission is checked against this installation: the installed harness version (from `claude --version` or `codex --version`), `--session-mode` (always explicit; the record cannot select it), this platform (`process.platform`), the commit this relay was installed from (an npm installation's lock entry `resolved` ending in `#<commit>`, or a git checkout's `HEAD` with no uncommitted tracked changes; a local tarball install records none and cannot qualify), and the sha256 of the subscriber file's bytes. The record's build results must name that relay commit, subscriber digest and platform exactly. Its contract evidence need not name the installed harness version: install merges the record with the probing host's shared observations file when `--observations FILE` names it (only with `--qualification`; an absent file adds nothing), then with the observations in the host contract store (`RELAY_STATE_DIR`, or `$XDG_STATE_HOME/relay`, then `qualification/<harness>.json`; an absent store adds nothing), and resolves each contract check at the installed version and mode, or carries it from the latest earlier version where it was observed. Each route admitted on a carried check prints one warning on stderr, on plan and apply alike:

```text
relay: warning: route (claude-code,UserPromptSubmit,observer,600000) at claude-code 2.1.336 interactive is admitted on carried evidence: selection from 2.1.335 (2026-12-03T11:36:00Z), decode from 2.1.335 (2026-12-03T11:36:00Z), ...; the contract probe has not observed these checks at this version
```

A check whose nearest conclusive observation, at the installed version or the closest earlier version that has one, is `drift` refuses the route: `UNQUALIFIED_ROUTE` with `unqualified route (HARNESS,EVENT,ROLE,OUTER_MS): CHECK drifted at VERSION (AT): EVIDENCE`. A route on a fail-closed Stop or SubagentStop (an event with the retry escape), whatever its role, is never admitted on carried retry evidence: it needs `retryFlag` passed and observed at the installed version and mode. `install --apply` appends each target the cutover changed to the store's `cutovers` list, with the absolute artifact path and the frozen recovery command (`PRIOR_NODE PRIOR_RELAY rollback --artifact ARTIFACT`, from the relay pair the target pinned before the cutover, or this installation's own when it pinned none); the contract probe's drift alarm points to that entry. The settings are written before the entry, so a store that cannot be written fails the command after the apply with `CUTOVER_UNRECORDED`, naming the artifact and each target's frozen rollback command: keep that artifact, since nothing else records the cutover. `--event NAME` (repeatable, a binding name such as `SessionStart` or `Notification:idle_prompt`) installs exactly those bindings and leaves every other entry, relay's included, byte-for-byte; without it every default binding is installed and must qualify. The schema-1 `--evidence` record keeps its own domain (capability probes for guard bindings and the ask route) and never qualifies a dispatch route. An install whose settings already pin a prior relay to the same subscriber file refuses with `PAIR_NOT_RETAINED`: each cutover pins a new versioned relay and subscriber file, so the prior pair stays runnable for rollback ([adapters.md](adapters.md#route-qualification)).

Which routes can qualify today, and what each still lacks, is in [adapters.md](adapters.md#route-status).

`relay pairs` reads a settings or `hooks.json` file and prints, as JSON by default, each distinct node, `relay.js` and subscriber file its relay dispatch entries pin, with the events that run it and three digests: `nodeDigest` (sha256 of the node executable), `binaryDigest` (sha256 over the relay package's `package.json`, `bin/` and `src/`, each relative path with its file sha256, sorted) and `configDigest` (sha256 of the subscriber file). An entry written before `--node` or `--subscribers` pins `null` for that part. A pinned file that cannot be read fails with `PAIR_UNAVAILABLE`.

`--json` and `--pretty` are global and mutually exclusive; `RELAY_FORMAT` sets the default (`hook` and `ask` ignore it because they print only the harness reply), and `install` is JSON by default (its output is the installation artifact). Each hook command `install` writes runs `relay.js` through the installer's own Node (`process.execPath`, absolute and quoted) so GUI-launched harnesses under macOS `launchd` (`PATH=/usr/bin:/bin:/usr/sbin:/sbin`) find Node without `#!/usr/bin/env node`. `--node PATH` (Claude Code and Codex only) writes that Node path instead, as given and unresolved; it must be an absolute path to an executable file meeting `engines.node` (`>=22`), or `install` exits `2`. When the Node or `relay` path lies inside a version-specific directory (`nvm`, `n`, `fnm`, `nodenv`, `Volta`, `asdf`, `mise`, or Homebrew `Cellar`), a successful `install --apply` prints one `relay: warning: …` line per path on stderr.

`list` emits one JSON `Listing` under `--json`, and otherwise one line per agent: `<id> <harness> <state> <scope>`, followed by ` root=<root>` on a row that records a root (a Codex worker). `reap` prints `{"reaped":N}` under `--json` and `Reaped N agent(s).` otherwise. `rollback` prints nothing on success in either mode. Diagnostics go to stderr. On runtime failure any CLI command (except `relay ask` runtime pass-through and `agy` hook failure overrides; see [adapters.md](adapters.md#failure-modes)) exits `1` with one stderr envelope whose `kind` is `<command>_failed`:

```json
{"error":{"kind":"list_failed","detail":"CORRUPT_STATE: cannot read registry JSON"}}
```

or, outside `--json`, `relay: <detail>` on stderr. A CLI usage error (an unknown command, `relay inbox` or `relay peer` alone without a subcommand, or a missing or invalid argument) exits `2` with one line on stderr naming the problem. The CLI exits explicitly once its reply is flushed so a filesystem operation past the deadline is abandoned.

### Addressed questions

| Command | Caller and effect |
| --- | --- |
| `relay addressed submit --file PATH` | Send a detached question from the invoking agent to the exact agent ID in the envelope. |
| `relay addressed status ID` | Inspect route evidence, liveness and lifecycle as the sender. |
| `relay addressed withdraw ID` | Withdraw the sender's pending request. |
| `relay addressed take ID` | Collect the sender's durable, attributed answer. |
| `relay addressed list [--since N]`, `watch [--since N]` | List or stream requests for the invoking recipient. |
| `relay addressed get ID` | Read the question as the recipient. |
| `relay addressed receive ID [--revision REV]` | Acknowledge the question using its exact revision when pinned. |
| `relay addressed answer --file PATH` | Save a correlated answer as the recipient. |
| `relay addressed recover status\|withdraw\|take ID` | Use an outside local terminal with no native session hint to recover the entry. |

Use `--file -` for standard input. Reuse the full original question or answer
envelope to replay it. The CLI derives the actor from `relay whoami`, and
the service binds it to the exact session and process incarnation. A missing
service reports `SERVE_UNAVAILABLE`. An already-answered refusal carrying a
saved answer includes the winning entry in JSON stderr and summarizes the
winning answer in pretty stderr. See the [addressed socket protocol](questions.md#addressed-socket-operations).

### Addressed notices

The same commands carry one-way notices between two bound agent sessions
([addressed notices](questions.md#addressed-notices)).

| Command | Caller and effect |
| --- | --- |
| `relay addressed submit --file PATH` | Send a `notice` envelope to the exact agent ID in `to`. Replay the same envelope to recover a lost reply. |
| `relay addressed list [--since N]`, `watch [--since N]` | List or stream the invoking recipient's questions and notices. |
| `relay addressed get ID` | Read the notice as the recipient. Reading does not acknowledge it. |
| `relay addressed receive ID` | Acknowledge the notice. `--revision` is refused for a notice. |
| `relay addressed status ID`, `withdraw ID` | Inspect delivery, receipt and route evidence, or withdraw the notice, as the sender. |
| `relay addressed recover status\|withdraw ID` | Recover the notice from an outside local terminal. |

`take` and `answer` refuse a notice with `NOT_A_QUESTION`. The service needs
both admission settings ([inbox service runbook](runbooks/inbox-service.md#addressed-admission))
to admit a new notice.

Two guards present pointers to queued notices; they are hook subscribers,
not commands to run by hand. `relay addressed stop --include-notices` adds
notices to the Claude Code Stop batch after questions and broadcasts.
`relay addressed context` presents them as context before the next tool call
of a Claude Code or Codex session; `relay hook` does this itself for a
subscriber entry with that `argv`, without starting the command. Both put only
notice IDs and sender identities in the hook reply, never notice text. The
commands allow silently, with `ADDRESSED_LOOKUP_FAILED: <code>` on stderr, when
the service or binding cannot be confirmed. See
[addressed notice routes](adapters.md#addressed-notice-routes).

### Registry consumers: `relay list --json`

`relay list --json` emits one `Listing`, with `snapshot: null` when no registry
exists. `liveness` is keyed by agent id; each value describes that agent's process
status. Consumers check a non-null `snapshot.schema` before reading its fields and
refuse unknown versions, as relay's validators do. Within schema 2, changes are
additive only: new optional fields, which consumers ignore. Any other change bumps
the schema. The [registry reference](registry.md#state-layout-and-agentsjson)
describes the current snapshot and agent fields.

### Calling session: `relay whoami`

`whoami` takes no arguments. It follows `list`'s output mode: pretty by default,
with `RELAY_FORMAT`, `--json` and `--pretty` selecting the format. Consumers must
pass `--json`. JSON stdout is one schema-1 result line:

- `resolved`: `agent` is the exact registered Agent row, including its process
  handle; `rootSession` is `codex:<CODEX_SESSION_ID>` when present for Codex,
  otherwise `null`.
- `outside`: the complete ancestry contains no harness process. The registry is
  not read, so even a corrupt registry does not fail this answer.
- `unresolved`: a harness boundary exists, but no single session can be named.
  `code` and `message` explain why.
- `failed`: identity could not be determined. This exits `1`; the other three
  statuses exit `0`. Invalid arguments exit `2`.

Every result includes `schema: 1`, `native`, `nativeSource` and `nativeSession`.
Whenever a harness is found, the successful result also has `harness`, `boundary`
(`harness`, `role`, full `process` Handle), and `hint` (the effective native hint
or `null`). Roles are `session`, `daemon` and `bg-pty-host`. Ancestry determines
registered identity; native values only select or check a row of that harness.
Nested harnesses never resolve using an outer harness's variables.

`native` always reports all five keys separately: `CLAUDE_CODE_SESSION_ID`,
`CODEX_THREAD_ID`, `CODEX_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID` and
`PI_SESSION_ID`. Entries
are `{"state":"absent"}`, `{"state":"empty"}`,
`{"state":"present","value":"..."}`, or invalid with `reason` equal to
`not-unicode` (no value) or `control-characters` (JSON-escaped value).
For example, this is machine data, not human text:

```json
{"CLAUDE_CODE_SESSION_ID":{"state":"absent"},"CODEX_THREAD_ID":{"state":"present","value":"t1"},"CODEX_SESSION_ID":{"state":"invalid","reason":"control-characters","value":"r1\u0009x"},"ANTIGRAVITY_CONVERSATION_ID":{"state":"empty"},"PI_SESSION_ID":{"state":"absent"}}
```

`nativeSource: "raw"` means Linux's raw `/proc/self/environ` bytes.
`nativeSource: "decoded"` means Node's decoded environment. Darwin always uses
decoded evidence: invalid UTF-8 cannot be distinguished from U+FFFD, so a nonempty
value containing U+FFFD is `{"state":"unverified","value":"..."}` instead of
`present` or `not-unicode`. On Linux, inability to read the raw environment is a
failure carrying the decoded evidence.

`nativeSession` is true exactly when any eligible variable is `present`, `invalid`
or `unverified`; absent and empty variables do not count. Eligible variables are
Claude's session id, Codex's **thread** id, agy's conversation id and pi's
session id.
`CODEX_SESSION_ID` is root metadata and never substitutes for a thread. This
boolean is independent of `status`, including on failures.

Claude uses a nonempty Unicode session id as `hint`, including control characters;
invalid Unicode, unverified and empty values give no hint. Codex uses a present
thread id, otherwise a present root id; either invalid or unverified value refuses
resolution. agy requires its present conversation id, and pi its present session
id. pi sets that for its shell tool only, so another command pi starts carries none
(`MISSING_HINT`) or an outer pi session's (`HINT_MISMATCH`). Other harnesses use
no hint.

| Unresolved code | Meaning |
| --- | --- |
| `NOT_REGISTERED` | No row matches the boundary's handle; the message diagnoses near misses. |
| `AMBIGUOUS` | Several rows qualify without a selecting hint. |
| `HINT_MISMATCH` | The hint names a different session. |
| `WORKER_NEEDS_THREAD` | A Codex worker cannot be selected without its own thread id. |
| `MISSING_HINT` | agy's conversation id or pi's session id is absent or empty. |
| `HOSTING_PROCESS` | The nearest Claude process is a daemon or pty host. |
| `HIDDEN_ANCESTRY` | A harness at pid 1 with ppid 0 hides the actual session. |
| `INVALID_NATIVE_VALUE` | Codex, agy or pi has an invalid or unverified native value; Claude never returns this code. |
| `REGISTRY_UNREADABLE` | The registry cannot be read or validated; the message names the cause. |

Failures use `ENVIRONMENT_UNREADABLE`, `PROCESS_UNREADABLE`, `BOOT_ID_UNREADABLE`
or `UNSUPPORTED_PLATFORM`. An unreadable, vanished or cyclic ancestor, or a boundary
whose start changes after the walk, fails rather than returning `outside`.
Linux and Darwin are supported; tasks retains its own Linux-only claim policy.

`whoami --json` is the **one runtime-failure stdout exception**: it writes the
failed result to stdout as well as the usual `whoami_failed` envelope to stderr:

```json
{"schema":1,"status":"failed","code":"ENVIRONMENT_UNREADABLE","message":"cannot read raw process environment","native":{"CLAUDE_CODE_SESSION_ID":{"state":"absent"},"CODEX_THREAD_ID":{"state":"present","value":"t1"},"CODEX_SESSION_ID":{"state":"absent"},"ANTIGRAVITY_CONVERSATION_ID":{"state":"absent"},"PI_SESSION_ID":{"state":"absent"}},"nativeSource":"decoded","nativeSession":true}
```

Pretty success is one line: `resolved <agent.id> (<harness>, <agent.project>)`,
`outside`, or `unresolved <harness> <code>: <message>`. Pretty failure writes only
`relay: <code>: <message>` to stderr. Human fields containing any control character
are replaced entirely by `[control characters]`, including registry ids and
projects; ordinary ids print normally. JSON machine values retain escaped data.

Within `schema: 1`, relay may add codes and optional fields. Any other change
requires a new schema number. Consumers handle unknown codes by status with the
message, and treat unknown statuses or schemas as failures.

| Consumer | Reads and applies |
| --- | --- |
| tasks claims | Accepts `resolved` only; refuses `unresolved` with its message and existing `TASKS_SESSION` advice (namespace advice for `HIDDEN_ANCESTRY`). Its Linux-only rule applies to `agent.process`. Proof-only ownership requires `boundary.process` to match the claim's pid, start, host and boot. Codex also requires a present `CODEX_THREAD_ID` naming the claim and refuses an invalid `CODEX_SESSION_ID`; the root never substitutes for the thread. agy requires a present conversation id naming the claim. Claude checks a non-null `hint` against the claim, verbatim including controls; a null hint passes. These remain tasks' policies. |
| kit hooks | Uses only `nativeSession` on every status, including `failed`, to decide whether this is an agent session; the kit decides the action. |
| transponder | Needs no identity call: `ask` already supplies `session_id`, looked up through `readSnapshot`. |

The [pi wrapper](adapters.md#pi-translation-rules) selects its own release and subscriber file. The installer handles Claude Code and Codex only. The OpenCode v1 plugin, package subpath and install route have been removed. Existing rollback artifacts remain readable.


Local tarball smoke tests cover package exports, portable JSON fixtures, the named pi binding and absence of the retired plugin, the installed CLI, the packaged interaction schema (`schemas/interaction/message.schema.json`), and the shipped operator runbooks ([`inbox-service.md`](runbooks/inbox-service.md) and [`registry-lock-repair.md`](runbooks/registry-lock-repair.md)). Contributor release and probe procedures live in the repository at `docs/runbooks/release.md` and `docs/runbooks/answer-route-probes.md`.

### Quiet-host holds

The `relay quiet-host` commands use the private local service socket. Times are
absolute UTC epoch milliseconds. Request, operation, and attachment IDs are UUIDs.

| Command | Arguments and result |
| --- | --- |
| `open` | `ID --deadline MS --expires-at MS [--exemption FILE]`. Returns the committed opening revision, expiry and issuance snapshot. The optional JSON file contains `member` with `agentId` and `process`, a `reason`, and a boolean `releaser`. |
| `extend` | `ID --revision N --expires-at MS [--operation-id UUID]`. The proposed expiry must be later than the current expiry. |
| `close` | `ID [--operation-id UUID]`. Returns the saved close and its revision, including on replay. |
| `lookup` | `AGENT-ID` such as `codex:thread-id`. Returns `state` and `obligations`. A guard refuses a start only for a positive unexpired obligation in a `known` reply. Both an empty known reply and an unknown reply permit the start. |
| `status` | `ID [--verified]`. Reports the recorded state or verifies it with HQ. The result includes the acquisition deadline outcome, expiry, evidence coverage, and release progress. |
| `watch` | `ID`. Streams the aggregate status as newline-delimited JSON. |
| `received`, `check` | `ID`. A bound recipient records receipt or asks HQ to refresh its own row. |
| `wait` | `ID [--slice-ms MS] [--attachment-id UUID]`. Waits on this request, retaining its attachment ID on reconnect. A slice returns `still held`, `released`, `cancelled` or service unavailable. The maximum slice is ten minutes. |
| `enter` | `ID --pid PID --label TEXT [--wait-ms MS]`. Asks to start work under the launch ID, bound to process `PID`, which must outlive the work. Prints one `state` object; see the table below. Needs no agent session. |
| `leave` | `ID`. Ends the launch: `{state: "ended", end}` exits 0, also on replay; `{state: "refused", code}` for `NOT_FOUND` or invalid input exits 1; `{state: "unknown"}` exits 5. It does not retry. |

Supply the same operation ID when retrying an extension. A successful wait
reports release only from a correlated service close reply. If the service
remains unavailable at the last known expiry, the wait reports that outcome
and exits 1. The next guard lookup determines whether an extension applies.
See [the quiet-host socket contract](holds.md#quiet-host-socket-contract).

`enter` outcomes keep `held` and `unknown` apart:

| `state` | Meaning | Exit | The launcher |
| --- | --- | --- | --- |
| `admitted` | Recorded, with `id`; every later hold counts it | 0 | Starts the work and calls `leave` when it ends |
| `held` | Active holds withhold it; `holds` lists `id` and `expiresAt` | 3 | Does not start |
| `unknown` | No socket, a refused connection, a 5-second request timeout, a Relay without the operation, an invalid reply, or a service error other than the four below | 5 | May start, saying the hold state was unknown |
| `refused` | Exactly `CAPACITY`, `BINDING_UNCONFIRMED`, `ID_CONFLICT` or `INVALID_INPUT`, in `code` | 1 | Does not start |
| `ended` | The ID names a launch that already ended; `end` says how | 1 | Does not start; a new launch takes a new ID |
| `cancelled` | `SIGINT` or `SIGTERM`; `leave` reports the ID's fate: `ended`, `not admitted` or `unknown` | 4 | Does not start |

Usage errors exit 2. A process whose handle cannot be captured is `refused`
with `BINDING_UNCONFIRMED` before any request. `--wait-ms MS` retries a `held`
answer once a second; each retry is a fresh admission. An unavailable service
before any `held` answer is `unknown` at once. After one, the wait returns
`held` with the holds last told when its limit comes first, and `unknown` only
once their latest expiry has passed with the service still unavailable. A
signal during an `enter` request waits for its reply and sends `leave` when
it may have been admitted.

After an `unknown` enter, send `leave` for that ID when the launched work
ends, or straight away if the launcher does not start it: the request may have
been admitted, and `NOT_FOUND` means it was not. After `cancelled` with `leave:
"unknown"`, retry `leave`. A launcher whose own checks fail after `admitted`
calls `leave` without starting. Relay ends a launch whose launcher dies, so a
lost `leave` costs a false busy no longer than the launcher lives.

## Error codes

Errors are ordinary `Error` instances carrying `code` and optional internal `cause` (causes may retain OS errors internally but are not serialized into diagnostics).

Storage, process, lock, dispatch, install, and model error codes:

- `INVALID_INPUT` (malformed native payload, invalid handle/input, or a guard's required private field failing its structural or size bound; preflight guard diagnostics name only the guard and invalid key(s)), `INPUT_TOO_LARGE` (native input exceeds the 4 MiB outer read bound; emits a nonblocking exit `0` continuation with empty stdout and stderr diagnostic only after validated config and budget establish zero guards for `(harness, kind, nativeEvent)`, failing closed otherwise), `INPUT_TIMEOUT`, `UNSUPPORTED_EVENT`, `UNSUPPORTED_HARNESS`
- `INVALID_SCHEMA`, `CORRUPT_STATE`, `REGISTRY_SUPERSEDED` (`REGISTRY_SUPERSEDED` also appears as a diagnostic when a mutation replaces a schema-1 registry)
- `PROCESS_UNREADABLE`, `PROCESS_UNAVAILABLE`, `DEADLINE_EXCEEDED`
- `LOCK_TIMEOUT`, `LOCK_IDENTITY_UNKNOWN`, `LOCK_REPAIR_REQUIRED`, `LOCK_CLEANUP_FAILED`, `LOCK_OWNERSHIP_LOST` (see [`registry-lock-repair.md`](runbooks/registry-lock-repair.md))
- `IO_ERROR`, `GIT_ERROR`, `USAGE`
- `INVALID_ARTIFACT` (an install artifact fails validation, or a rollback artifact file is not valid JSON; the message names the file), `TARGET_DRIFT` (an install or rollback target holds neither the artifact's before nor after image, or is absent where the operation expected an image; the message names the path, says which, and names the image the operation expected), `UNSAFE_TARGET` (a target is a symlink or not a regular file)
- `EXECUTABLE_NOT_FOUND`, `EXECUTABLE_UNUSABLE` (subscriber command resolution; see [Subscriber commands](#subscriber-commands))
- `CONTAINMENT_FAILED` (a subscriber group or the dispatch supervisor could not be contained; see [Subscriber containment](#subscriber-containment)); `SESSION_HANDLE_UNAVAILABLE`, `RECORD_UNAVAILABLE`, `CLEANUP_INCIDENT` and `SUBSCRIBER_SKIPPED` appear only as diagnostics
- `INVALID_QUALIFICATION` (a HookQualification record or contract block fails validation), `INVALID_STORE` (the host contract store or a shared observations file fails validation, or a change would alter an existing observation, reset or cutover), `UNDECLARED_WRITER` (promotion found no writer declaration, or none for the harness), `NOT_DECLARED_WRITER` (the declaration names another host or platform as the harness's writer), `INVALID_DECLARATION` (the writer declaration fails validation, or names more than one host for one harness), `UNQUALIFIED_ROUTE` (a route an install would write is not admitted: missing or unmatched build results, a drifted or unknown contract check, or a fail-closed Stop without observed retry proof; the message names the route and the missing proof or its owner), `CUTOVER_UNRECORDED` (`install --apply` wrote its targets but could not record the cutover in the host contract store; the message names the store's own error, the retained artifact and each target's frozen rollback command), `PAIR_NOT_RETAINED` (a cutover would hand a prior relay's subscriber file to a different relay), `PAIR_UNAVAILABLE` (`relay pairs` cannot read a pinned node, relay package or subscriber file)
- `INVALID_REPLY`, `UNSUPPORTED_REPLY`, `INVALID_CONFIG`, `INVALID_EVIDENCE`, `UNSUPPORTED_BINDING`, `GUARD_FAILED`, `UNSUPPORTED_ROLE` (a matching subscriber's role is not yet delivered by this build)
- `BACKGROUND_UNREADABLE` (appears only as a diagnostic on Claude Code `Stop`, never as a thrown error)
- `AGY_CLASSIFICATION_UNAVAILABLE` (appears only as a diagnostic on `agy` registry mutations when conversation classification is unavailable or capped, never as a thrown error)
- `INVALID_ROLLOUT`, `INVALID_RECORD`, `UNSUPPORTED_RUNTIME` (agy model resolution requires SQLite support in the running Node)

Interaction error codes (`relay serve`, `relay ask`, `relay inbox`, `relay presence`, `relay peer`, `relay addressed`; see [questions.md](questions.md#failure-modes), and [holds.md](holds.md#failure-modes) for `relay quiet-host` and `relay broadcast`):

| Codes | Meaning |
| --- | --- |
| `ALREADY_ANSWERED`, `ANSWERED` | A saved answer won; it is retained with the response. |
| `WITHDRAWN`, `EXPIRED`, `RELEASED`, `UNDELIVERABLE`, `RECEIVED` | The requested lifecycle action cannot run in that state; `RECEIVED` is an acknowledged addressed notice. |
| `ADMISSION_DISABLED` | A new addressed question, addressed notice or broadcast while its service admission setting is off. |
| `STALE`, `INVALID_ANSWER`, `LOCAL_ONLY` | Revision mismatch, invalid item values, or remote authorization answer. |
| `NOT_WAITER`, `NOT_ANSWERED`, `NOT_HANDED`, `NOT_SUPERSEDABLE` | Route ownership or transition precondition failed. |
| `ID_CONFLICT`, `NOT_FOUND`, `NOT_A_QUESTION` | Conflicting message identity, missing entry/native call, or wrong entry kind. |
| `BINDING_UNCONFIRMED` | `relay addressed`: a session the operation depends on could not be confirmed alive as the exact process on record, or the recipient has no registered process. |
| `INVALID_PARTIES` | An addressed answer whose `from` and `to` do not reverse the question's parties. |
| `NO_RUN`, `RUN_EXISTS`, `RUN_CLOSED`, `RUN_EXPIRED`, `NO_PEER`, `PEER_GONE`, `NOT_A_MEMBER`, `ROLE_TAKEN`, `SAME_SESSION` | `relay peer`: the task's run, or this session's place in it, does not allow the command. |
| `NO_SESSION`, `WORKER_SESSION` | `NO_SESSION`: a `relay peer`, `addressed`, `broadcast` or `quiet-host` command that needs an agent session run outside one, or run from a process detached from one; `relay addressed recover` run inside one. `WORKER_SESSION`: `relay peer` or `relay addressed` run from a worker thread. |
| `UNSUPPORTED_HARNESS`, `SESSION_GONE`, `MESSAGE_TOO_LONG`, `NOT_A_NOTICE` | `relay peer`: an unsupported harness, a wait outliving its session, text over 2,000 characters; `seen` on a question. |
| `INVALID_MESSAGE`, `INVALID_INPUT`, `INVALID_REQUEST`, `UNKNOWN_OP` | Invalid message, native input/presence/cursor, socket frame, or operation. |
| `UNSUPPORTED_PROTOCOL` | `hello` named no [public inbox protocol](questions.md#public-inbox-protocol) version this relay supports; `supported` lists the ones it does. |
| `SERVE_RUNNING`, `SERVE_UNAVAILABLE`, `STORE_FAILED` | Existing live service, unavailable socket, or failed durable write requiring restart. |
| `CLEANUP_FAILED` | `relay serve` exits `1`: a listener or the Codex connector did not close cleanly. |
| `WATCH_INTERRUPTED` | `relay addressed watch` lost its connection or binding; the message gives the last sequence to resume from with `--since`. |
| `INVALID_CONFIG`, `INVALID_ENTRY`, `HARNESS_UNAVAILABLE`, `UNSUPPORTED_ROUTE`, `UNEXPECTED_STATE` | Invalid configuration (including a `serve.sock` path over the platform limit) or durable entry, failed harness version probe, or unsupported route/state. |
| `FORBIDDEN`, `UNSUPPORTED_MEDIA`, `TOO_LARGE`, `INTERNAL`, `UNAVAILABLE` | HTTP guard, media/body limit, internal failure, or shutdown. |

## Local broadcasts

The [broadcast socket contract](holds.md#broadcast-socket-contract)
defines the private local CLI and socket operations for informational notices,
shared-subsystem holds and save-for-shutdown. They use the same inbox sequence
and durable store as addressed questions. The mixed Stop lookup is opt-in
and retains the ordinary question response shape for addressed-only clients.
