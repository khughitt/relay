# Interaction Messages, Inbox Service, and Question Routes

Type: protocol, data model; document types 1.

`relay serve` maintains a durable interaction inbox under `$STATE/inbox/`, exposed over a private Unix domain socket (`$STATE/serve.sock`), the CLI (`relay ask`, `relay inbox`, `relay presence`, `relay peer`), and an optional guarded loopback/Tailscale HTTP surface. No root package export is added for interaction modules; the packaged JSON Schema is `schemas/interaction/message.schema.json` and the shipped operator runbook is [`inbox-service.md`](runbooks/inbox-service.md). See [api.md](api.md) for CLI summaries and error codes.

## Messages and entries

Times are Unix milliseconds; message IDs and `answerId` are sender-generated lowercase UUIDs (uppercase UUID text fails with `INVALID_MESSAGE`). `Harness` in native question metadata is `'claude-code' | 'codex' | 'opencode'`. An agent party's `agentId` is `<prefix>:<session id>`, where the prefix is one of those, `agy` or `pi`. An agy or pi agent can ask only detached questions; relay has no native question route for either.

```ts
type Party = { kind: 'agent'; agentId: string } | { kind: 'user' };
type Surface = 'phone' | 'desktop' | 'cli' | 'terminal';
type Kind = 'question' | 'answer' | 'defer' | 'withdrawal' | 'notice';
type Message = {
  schema: 1;
  id: string;            // this message
  kind: Kind;
  correlationId: string; // the question's id; a question's own id; a notice's own id
  from: Party;
  to: Party;
  createdAt: number;
  context: { project: string | null; taskId: string | null; cwd: string | null };
  body: QuestionBody | AnswerBody | DeferBody | WithdrawalBody | NoticeBody;
};

type QuestionBody = {
  class: 'clarification' | 'artifact-review' | 'authorization';
  expiresAt: number;
  native: { harness: Harness; sessionId: string; callId: string } | null;
  artifact: { ref: string; revision: string } | null;
  supersedes: string | null;               // id of a question this one replaces
  items: Item[];                           // 1 to 4
};
type Item = {
  id: string;                              // stable within the question
  header: string;                          // at most 16 characters
  prompt: string;                          // at most 1000 characters
  type: 'boolean' | 'single' | 'multi' | 'text';
  options: Option[];                       // 2 to 4 for single and multi; empty otherwise
  recommended: string | null;              // an option id, or null
  allowOther: boolean;                     // free text beside the options; single and multi only
  maxLength: number | null;                // text only, at most 2000
};
type Option = { id: string; label: string; description: string | null };

type Value =
  | { type: 'boolean'; value: boolean }
  | { type: 'choice'; optionIds: string[] }        // exactly 1 for single
  | { type: 'other'; text: string }                // only when allowOther
  | { type: 'text'; text: string };
type AnswerBody = {
  answerId: string;                    // client-generated UUID; the idempotency key
  surface: Surface;
  outcome: 'answered' | 'declined';
  artifactRevision: string | null;     // the revision the responder saw
  values: Record<string, Value>;       // every item id when answered; empty when declined
};
type DeferBody = { surface: Surface };
type WithdrawalBody = {
  reason: 'asker' | 'user' | 'asker-gone' | 'superseded' | 'answered-elsewhere';
};
type NoticeBody = { expiresAt: number; title: string; text: string; level: 'info' | 'warn' };

type QuestionState = 'pending' | 'answered' | 'handed' | 'consumed' | 'unconfirmed'
  | 'undeliverable' | 'released' | 'withdrawn' | 'expired';
type EntryState = QuestionState | 'active';
type EntryFrame = {
  schema: 1;
  id: string;
  seq: number; // positive, durable service-wide sequence; gaps are allowed
  updatedAt: number;
  log: { seq: number; at: number; state: EntryState; cause: string }[];
};
type QuestionEntry = EntryFrame & {
  kind: 'question';
  question: Message;
  state: QuestionState;
  presentation: 'inbox' | 'desktop';
  route: { handback: boolean; waiter: Handle | null };
  answer: Message | null;
  handedAt: number | null;
  observed: Record<string, string> | { answers: Record<string, { answers: string[] }> } | null;
  withdrawal: WithdrawalBody | null;
  supersededBy: string | null;
  messages: { at: number; message: Message }[];
  observations: { at: number; surface: 'terminal'; answers: Record<string, string> | { answers: Record<string, { answers: string[] }> } }[];
};
type NoticeEntry = EntryFrame & {
  kind: 'notice';
  notice: Message;
  state: 'active' | 'expired';
  seen: boolean;
};
type Entry = QuestionEntry | NoticeEntry;
type Presence = { mode: 'here' | 'away'; updatedAt: number };
```

Questions contain 1–4 items; `single` and `multi` items have 2–4 options. Item IDs and option IDs are unique within their containers, and answers use option IDs rather than labels or positions. Unknown optional message fields are ignored, whereas unknown durable entry fields on disk are rejected. An `'answered'` outcome supplies every item; `'declined'` supplies `{}`. An `'authorization'` answer is local-only (`LOCAL_ONLY` over proxied HTTP), and even a saved answer grants no authority; a remote client may decline or defer. Raw harness payloads, transcripts, and environment values are never persisted.

### Addressed question storage

A question between two distinct agent parties uses the detached envelope with
`native: null`. It accepts the clarification and artifact-review classes.
The durable route has `handback: false`, `waiter: null`, and an `addressed`
object. Its `sender` and `recipient` each store an `agentId` and the full
registry `process` handle. `attemptedAt` and `receivedAt` start null.
A later presentation attempt replaces the previous attempt at a new service
sequence. It records the attempt time and leaves display unconfirmed.

A receipt records when the recipient acknowledged the question and leaves its
state pending. The recipient's answer can record the same receipt atomically
with the answer. The answer's parties reverse the question's parties. A saved
answer remains available after the delivery deadline. The first collection
stores `consumedBy` as the actual party. Retries preserve the earliest receipt,
the saved answer, and the original collection party. An unanswered question
expires at its delivery deadline. Withdrawal and receipt stop future attempts.

`RELAY_ADDRESSED_ADMISSION` is a service setting. It accepts `0` (the default)
or `1`. Enabling admission permits new addressed entries, including replacements.
Disabling admission after use leaves the capable reader able to recover existing
entries. Keep production admission off while an older rollback reader could open
the same store. An older reader can quarantine addressed entries.

## Lifecycle

| State | Meaning / human `--pretty` label |
| --- | --- |
| `pending` | Waiting, presented in the inbox or on the desktop. |
| `answered` | `answer saved` |
| `handed` | `handed to the agent` |
| `consumed` | `the agent received it` |
| `unconfirmed` | `handed, receipt not confirmed` |
| `undeliverable` | Saved answer shown with its recorded reason. |
| `released` | Returned to the harness's native question UI. |
| `withdrawn` | Voided by withdrawal, asker loss, or supersession. |
| `expired` | Deadline passed while `pending`. |

Only `consumed` means confirmed receipt. A valid first answer moves `pending -> answered`; the recorded waiter moves `answered -> handed` before writing the harness reply. A matching native confirmation moves `handed` or `unconfirmed -> consumed`; a mismatching confirmation or 60 s without confirmation after handoff yields `unconfirmed` (a late matching confirmation still moves `unconfirmed -> consumed`).

Detached questions (`native: null`, `from: { kind: 'agent', ... }`, `to: { kind: 'user' }`, `route: { waiter: null, handback: false }`) are stored in both `here` and `away` presence modes and survive connection close and asker loss. `take` moves a detached `answered` or `undeliverable` entry to `consumed` with cause `'take'`; a repeated `take` returns the `consumed` entry unchanged. Pending `take` fails with `NOT_ANSWERED`, closed `take` fails with `WITHDRAWN` or `EXPIRED`, and taking a native question fails with `UNSUPPORTED_ROUTE`.

`defer` releases a handback route (`pending -> released`); otherwise it leaves `pending` with `presentation: 'desktop'`. Asker loss or reaching `expiresAt` while an answer is saved (`state: 'answered'`) transitions to `undeliverable`. A retry with the saved `answerId` returns the entry in every answer-holding state; a competing answer or defer fails with `ALREADY_ANSWERED` (returning the winning entry), and withdrawal after answer fails with `ANSWERED`. An `artifactRevision` mismatch logs a `refusal:STALE` attempt row before returning `STALE` with the expected revision.

`relay serve` is the sole inbox writer (`src/interaction/store.js`). Startup `fsync`s `$STATE`, `$STATE/inbox`, and every writable ancestor whose child on the state path is owned by the service UID. This includes `/` for a root service with a root-owned child on that path. The service allocates monotonic sequence numbers in `inbox/seq` before publishing entries, prunes terminal entries older than 30 days at startup and daily (measured from `updatedAt`; taking an `undeliverable` answer restarts its 30-day window), and quarantines invalid durable entries in `inbox/rejected/`.

## Local socket protocol

`$STATE/serve.sock` (`src/serve/socket.js`) is privately owned with mode `0600`. Its path must fit the platform's `sun_path` less a terminating NUL (107 UTF-8 bytes on Linux, 103 on Darwin): serve refuses a longer one with `INVALID_CONFIG` before taking its lock or opening the inbox, and clients before connecting (`src/serve/socket-path.js`). Linux itself accepts a 108-byte path; relay reserves the NUL so one rule holds on both platforms, and past the full `sun_path` Node either fails with a bare `EINVAL` or, on Node 22, silently truncates the path to another file. On any other platform the check refuses with `INVALID_CONFIG`. Each newline-delimited JSON request is `{reqId, op, ...fields}` (capped at 1 MiB in UTF-8 bytes per line); responses are `{reqId, ok: true, ...result}` or `{reqId, ok: false, error: {code, message}, entry?, ...detail}`.

| `op` | Fields | Result / pushes / errors |
| --- | --- | --- |
| `ask` | `message` (question), `waiter` (`Handle \| null`), `handback` (`boolean`) | Detached asks require `waiter: null` and `handback: false`, always return `entry`, and create no waiter subscription. Codex native asks on this socket fail with `UNSUPPORTED_ROUTE` in either presence mode. On supported native routes a new ask returns `passthrough: true` while `here`, or `entry` with later `{type: "state", entry}` pushes. Expiry is clamped to `createdAt + 7d` (detached) or `createdAt + 23h` (Claude Code). Identical resends with the same waiter return the saved entry; a resend of an existing native question whose `waiter` handle does not match the recorded waiter fails with `NOT_WAITER`, and reusing an existing entry ID with different question content fails with `ID_CONFLICT`. |
| `handed` | `id` (question UUID), `waiter` (`Handle`) | `entry`. Invalid IDs return `INVALID_MESSAGE` and notice IDs return `NOT_A_QUESTION`. Only the recorded waiter may take the answer (`NOT_WAITER` otherwise). Replay is idempotent. |
| `take` | `id` (question UUID) | `entry`; consumes a detached `answered` or `undeliverable` question, or returns its `consumed` entry unchanged. |
| `confirm` | `harness`, `callId`, `observed` (native answers map) | `entry`. |
| `answer` / `defer` / `withdraw` | `message` of the matching kind | `entry`; socket withdrawal permits only `'user'` and `'asker'` reasons. |
| `notify` | `message` (notice) | `entry`; identical resend returns the saved notice, and any different content under that ID fails with `ID_CONFLICT`. |
| `seen` | `id` (notice UUID) | `entry`; marks a notice read (idempotent), `NOT_A_NOTICE` for a question. `relay peer wait` uses it as the reader's place. |
| `list` | optional `since` and `states` | `{seq, entries}`: nonterminal entries plus terminal entries changed after `since`, filtered by `states`. |
| `get` | `id` | `entry`, including terminal entries (`NOT_FOUND` if absent). |
| `presence.get` / `presence.set` | none / `mode` (`'here' \| 'away'`) | `presence`. |
| `watch` | optional `since` (default `0`) | Replays `{type: "entry", entry}` changes after `since`, subscribes atomically, returns `{seq}`, and streams live `entry` and `presence` pushes. |

Malformed JSON and JSON values other than objects return `INVALID_REQUEST`. A `seen` request pipelined after `notify` on the same connection waits for the notice to be stored.

Restart grants recorded waiters 10 s to reattach before confirmed-dead waiter sweeps withdraw pending questions or mark saved answers `undeliverable`. Detached `ask` messages validate party direction, route, and `createdAt <= serviceNow + 1000` (`INVALID_MESSAGE` otherwise) before replay lookup.

### Addressed socket operations

Each `agent.*` request supplies `actor: {agentId, process}`, with a full
registry handle. `agent.submit` also takes `recipient: {agentId, process}`
and a question `message`. The service confirms both bindings against its
registry and process evidence. Identical submissions replay the stored entry.
An ID collision returns a conflict without exposing the occupying entry.
A replacement must preserve both bindings. Pipelined requests on the same
socket wait for the preceding addressed operation. Other clients can read or
update the human inbox while binding checks run. If an inbox write delays a
completed check, the service refreshes the evidence once. A second delay
leaves the binding unknown and operations requiring it return
`BINDING_UNCONFIRMED`.

| Operation | Inputs beyond `actor` | Caller |
| --- | --- | --- |
| `agent.status`, `agent.withdraw`, `agent.take` | `id` | Bound sender or local recovery |
| `agent.get` | `id` | Bound recipient |
| `agent.receive` | `id`, `revision` (exact artifact revision or null) | Bound recipient |
| `agent.answer` | Correlated answer `message` | Bound recipient |
| `agent.list` | Optional `since` and `states` | Bound recipient |
| `agent.watch` | Optional `since` (defaults to zero) | Bound recipient |
| `agent.attempt` | Absolute host-monotonic `deadline` in milliseconds | Dedicated recipient Stop guard |

`agent.watch` replays matching entries and subscribes at the same service
cursor. Its pushes have `type: "agent.entry"`. Each live push rechecks the
recipient binding. Loss of that binding closes the watch. The CLI reports
an interrupted watch with its last emitted sequence for resumption. An attempt returns at most four
`{id, sender}` pairs after persisting presentation attempts. The service omits
questions whose sender is confirmed gone or replaced, even after a Claude Code
`/clear` keeps the process alive. Uncertain evidence stays uncertain.

Point operations return the addressed `entry`, `bindings` with current
liveness, and `routeEvidence` with disposition and manual coordination advice.
Claude Code is a candidate with `route unconfirmed` until an attempt is
recorded. An attempt establishes `delivery attempted, display unconfirmed`.
Other harnesses report `unsupported`. Expiry without harness evidence
reports `expired; first boundary unknown`. The read and attribution fields
in the entry show explicit receipt, answer and consumption. A session name
or observed attempt supplies no evidence of installed qualification.

The local CLI can send `actor: {kind: "local-user"}` for the three recovery
operations. It requires an outside invocation with no native session hint.
The private socket trusts same-UID clients to apply that local identity
check. Human inbox, native connector, joined-pair notice and HTTP routes
exclude addressed entries, including point lookups and replay.

### Addressed notices

An addressed notice is a one-way message from one live agent session to
another, bound to both sessions' exact registry incarnations. It needs no peer
run. The message is a `notice` envelope with `from: {kind: "agent", agentId}`
and `to: {kind: "agent", agentId}` naming two distinct sessions, and a
`NoticeBody`. The service stores it as its own entry kind:

```ts
type Slot = { boundary: 'mid-turn' | 'turn-end'; route: string; at: number }; // route is "<harness>:<native event>"
type AddressedNoticeEntry = EntryFrame & {
  kind: 'addressed-notice';
  notice: Message;
  state: 'pending' | 'received' | 'withdrawn' | 'expired';
  route: { sender: PeerMember; recipient: PeerMember; push: Slot | null; fallback: Slot | null; receivedAt: number | null;
    senderLost: { status: 'gone' | 'replaced'; at: number } | null };
  withdrawal: { reason: 'sender' | 'user' } | null;
};
```

**Lifecycle.** A notice is pending until the recipient acknowledges it
(`received`), the sender or the local user withdraws it (`withdrawn`), or its
`expiresAt` passes (`expired`). The clock is applied first, so a notice past
its deadline is expired whatever else is asked of it. The first terminal write
wins: a later receipt or withdrawal returns the saved entry with `RECEIVED`,
`WITHDRAWN` or `EXPIRED`, and repeating the same action returns the first
outcome. Reading a notice never acknowledges it. A terminal notice is kept for
the same 30 days as other entries. Each `log` row names its cause: `notice` (creation),
`slot:push`, `slot:fallback`, `sender:gone`, `sender:replaced`, `receipt`,
`withdrawal:sender`, `withdrawal:user` or `expiry`. A load quarantines an entry whose log does
not replay to its stored state.

**Presentation slots.** Each notice has two slots, each used at most once
across retries, reconnects and service restarts. The `push` slot belongs to a
mid-turn boundary and the `fallback` slot to the turn end. A slot is reserved
durably before the reply that carries its pointer, so a caller that hangs up
after sending its attempt still spends the slot. A second reservation of a spent slot
is refused inside the service with `SLOT_USED`, and the notice is left out of
that reply. No operation returns that code. Once both slots are spent,
or the boundary a slot needs has no route, the notice waits for a manual
read. Receipt or withdrawal stops both slots. A reservation needs fresh
`alive` evidence for both the recipient and the sender. An uncertain answer
reserves nothing and the attempt returns no notices for that place. When an
attempt finds the sender's exact binding `gone` or `replaced`, it records
that in `route.senderLost` with a `sender:gone` or `sender:replaced` log row.
That binding never returns, so the notice leaves both slots' eligibility for
good. It stays pending: the recipient can still read and acknowledge it, and
the sender or the local user can still withdraw it. The store keeps an
in-memory index, by exact recipient binding and boundary, of pending notices
whose slot for that boundary is unused and whose sender is not marked lost.
An expired notice stays in it until the inbox clock writes its expiry, so a
positive answer is a hint. A lookup that finds nothing never reads the
registry or probes a process.

**Admission.** A new notice needs both `RELAY_ADDRESSED_ADMISSION=1` and
`RELAY_ADDRESSED_NOTICE_ADMISSION=1`. Each defaults to `0`. Either one unset
refuses a new notice with `ADMISSION_DISABLED`, and question admission alone
never admits a notice. First admission also requires a bound sender, an exact
live recipient, `expiresAt` in the future, and `createdAt` no more than one
second ahead of the service clock. The entry is persisted before the reply.
Replay compares only the stored sender binding and the message. An identical
resend by the still-bound sender returns the saved entry whatever has happened
to the recipient since, even with admission off. A notice is never retargeted
to a replacement process. Different content under the same ID is
`ID_CONFLICT`.

**Rollback readers.** A reader that predates notices quarantines
`addressed-notice` entries. Keep notice admission off while such a reader
could open the same store. With admission turned off again, the
notice-capable reader still reads, acknowledges, withdraws and expires
existing notices, and round-trips a store that mixes questions, broadcasts,
holds and notices without rewriting it. Once notices exist, roll back only to
a notice-capable reader, or to a restored backup reconciled with every write
made since it was taken
([inbox-service runbook](runbooks/inbox-service.md#addressed-admission)).

**Isolation.** Only the two bound parties and the local user see a notice.
The recipient reads and acknowledges it, and the sender checks status or
withdraws it. The local user can recover status or withdraw from an outside
terminal. Anyone else gets `NOT_FOUND`. The human inbox, phone fetch,
`notify`, `seen`, native connectors and HTTP routes never show notices.
`agent.list` and `agent.watch` return them only when the caller opts in with
`kinds`, including on replay from `since`. Their `states` filter takes
the notice states as well as the question states. `agent.take` and `agent.answer` on
a notice refuse `NOT_A_QUESTION`.

| Operation | Notice inputs beyond `actor` | Caller and result |
| --- | --- | --- |
| `agent.submit` | Notice `message`; `recipient` (optional on replay) | Bound sender. The saved `entry` and its status. |
| `agent.get` | `id` | Bound recipient. The `entry`, with no receipt effect. |
| `agent.receive` | `id`, `revision: null` | Bound recipient. Acknowledges the notice. A revision is `INVALID_INPUT`. |
| `agent.status`, `agent.withdraw` | `id` | Bound sender or local recovery. `entry`, `bindings` and `routeEvidence`. |
| `agent.list`, `agent.watch` | `kinds` (a subset of `question` and `notice`); omitted means questions only | Bound recipient. |
| `agent.attempt` | `notices: {boundary}` (optional) | A recipient presenter. See below. |
| `agent.pending` | `boundary` (`mid-turn` or `turn-end`) | Dispatch's mid-turn lookup. `{pending: boolean}` from the index alone. |

`agent.attempt` without `notices` keeps its reply exactly as before. With
`notices: {boundary: "turn-end"}`, questions and broadcasts are selected
first. Notices then fill the places left, up to four items in all and the
8192-byte reply ceiling. A notice row that would not fit ends the batch with
its slot unused. With `notices: {boundary: "mid-turn"}`, the reply is
`{notices}` only. No question or broadcast is selected or charged an attempt,
and `includeBroadcasts` is `INVALID_INPUT`. Each notice row is `{id, sender}`;
text never enters a hook reply. `agent.pending` is a hint: a positive answer
is revalidated when the attempt commits.

Simultaneous attempts at both boundaries spend each slot once. They can make
the turn-end attempt's question binding check stale twice, and that attempt
then refuses `BINDING_UNCONFIRMED`, as described above. The Stop presenter
treats that as a failed lookup and allows the stop. The questions and any
unspent fallback slots are offered again at the next Stop.

`status` reports route evidence per recipient harness and boundary
([adapters.md](adapters.md#addressed-notice-routes)). No route reports
`waiting for boundary` yet, because readiness must come from a matched
qualification record (relay-6ec765). A spent slot appears only as
`entry.route.push` or `entry.route.fallback` (boundary, route and time), and
never means the notice was displayed. **The blocked-wait incident is not
solved.** A session blocked in a long tool call or a native wait reaches no
boundary, so a notice to it waits until that call returns. Serve-initiated
busy routes are owned by relay-a8d664. Manual coordination stays available
throughout.

## Quiet-host socket contract

A `kind: "hold"`, `purpose: "quiet-host"` entry uses the inbox's durable
sequence and a separate lifecycle revision. Ordinary inbox, phone and joined
peer operations have no access to holds. Issuance records one registry snapshot
identity. Later arrivals and replacement processes receive their own rows.
A guard lookup reconciles its exact registry identity before returning a
positive obligation.

The `quiet-host.` socket prefix provides these operations over the ordinary
request/response frame. Session actors use an exact `{agentId, process}`
binding resolved by the CLI. Local user recovery uses `{kind: "local-user"}`
from an outside CLI process with no native session hints. Like the other local
inbox operations, Relay's private socket is available to clients trusted by
the local user.

| Operation | Fields | Authority |
| --- | --- | --- |
| `open` | `actor, id, deadline, expiresAt, exemption` | Local user and positive HQ authorization |
| `extend` | `actor, id, operationId, revision, expiresAt` | Local user and positive HQ authorization |
| `close` | `actor, id, operationId` | Local user or exact designated exempt session |
| `lookup` | `agentId` | Local guard, response contains only request IDs and expiries |
| `status` | `actor, id, verified?` | Local user and exact exempt session see aggregate status. A bound recipient sees its row. Verified reads require aggregate access. |
| `watch` | `actor, id` | Aggregate access. Pushes use `type: "quiet-host.status"` and a `status` field. |
| `received`, `check` | `actor, id` | Exact bound recipient |
| `wait`, `detach` | `actor, id, attachmentId, process` | Exact bound recipient. After receiving a close, `detach` also takes its `releasedRevision`. |
| `enter` | `id, launcher, label` | Any local client, like `lookup`. Admits or withholds a launch; see [Launch admission](#launch-admission). |
| `leave` | `id` | Any local client. Ends an admitted launch. |

A wait attach returns `id`, `attachmentId`, `expiresAt`, `outcome`, and
`close`. After a held reply the socket can receive `type: "quiet-host.closed"`
with the same fields and the committed close. The acknowledgement records that
the client received the close. Only HQ evidence can establish discharge or
continuation. A disconnect preserves the attachment; clean detach or confirmed
death removes it. Explicit close and expiry answer the same waits.

The recorded verdict is current evidence since the service started. Verified
status checks coverage and refreshes each row. An aggregate watch reconciles
membership once per second and rechecks only busy or unfenced rows. Coverage
is matched by harness name and status displays the shared-installer assumption,
tested version, mode, configuration and gaps. Unknown liveness, uncovered
routes and unavailable evidence remain visible. The exempt session's host-load
checks judge the measurement itself.

### Launch admission

A launcher such as Band asks before it starts work that competes for the
host, so a hold counts that work while it runs. A `kind: "launch"`,
`purpose: "quiet-host"` entry records one admitted launch in the inbox store.
Ordinary inbox, phone, addressed and peer reads have no access to launches,
exactly as for holds. Its fields are the caller's `id` (a UUID reused on
retry), `launcher` (the full process handle of a process that outlives the
launched work, alive at `enter`) and `label` (1-256 bytes of display text, no
control characters, carrying no authority), and Relay's `state` (`open` or
`ended`), `live` (`alive`, `gone` or `unknown`, from the last probe of
`launcher`), `enteredAt`, `endedAt` and `end` (`left` or `launcher gone`).

`enter` validates its inputs and probes `launcher` first; a launcher not
confirmed alive is `BINDING_UNCONFIRMED`. Then, in the same commit chain that
commits hold openings:

1. An `id` naming any other entry, or a launch with different `launcher` or
   `label`, is `ID_CONFLICT`. The same inputs replay: `{outcome: "admitted",
   id}` for an open launch, `{outcome: "ended", id, end}` for an ended one.
2. Any active hold whose `expiresAt` has not passed withholds the launch:
   `{outcome: "held", holds: [{id, expiresAt}, ...]}`, earliest expiry first.
   Nothing is written.
3. At 32 open launches, `CAPACITY`. Launches whose launcher is confirmed dead
   are ended before counting.
4. Otherwise the launch is recorded `open`, and only then does the reply say
   `{outcome: "admitted", id}`.

So every `enter` and every `open` are ordered: either the launch exists when
the hold commits, or the hold exists when `enter` decides. Launches are never
exempt, whatever a hold's exemption names, so a hold also withholds the
launches its exempt session asks for.

`leave` ends an open launch with `end: "left"` and replies `{id, state:
"ended", end}`, also on replay; an unknown `id` is `NOT_FOUND`. A launcher that
never calls `leave` reads as running until it dies. Wherever Relay reconciles
hold membership (open, status, watch polling, lookup with active holds) and
before `enter` counts capacity, it probes each open launch's `launcher`: a
confirmed death ends the launch `launcher gone`, unknown liveness marks it
`live: "unknown"`. Ended launches prune with the inbox's 30-day retention.

Each active hold counts every open launch, since each was admitted before the
hold opened. A launch whose launcher is alive is `busy` (`admitted launch
running`) and makes the verdict `not quiet`; one with unknown liveness is
`unverifiable` (`launcher liveness unknown`) and caps it at `quiet except
unverifiable`. Aggregate status of an active hold lists them in `launches`
(`id, label, enteredAt, live, state, reason`); a closed hold's `launches` is
empty. Whenever a launch ends or its liveness changes, Relay in the same step
closes any expired hold as expiry and re-saves every hold still active, so the
recorded verdict, its acquisition and watch pushes follow. A service start
repeats that re-save once. Relay judges launches itself: the HQ verifier is
never asked about one.

### HQ verifier

The service sends one JSON object followed by a newline to the executable
configured in `RELAY_HOLD_VERIFIER`. It allows four concurrent processes, one
second per call and 64 KiB each for request and reply. A refused authorization
prevents the write. Unavailable, invalid or uncorrelated responses give unknown.
Each response echoes the full request in its `request` field. Relay fills in
the immutable proposal, cohort member, wait handles and requested slots from
its own state. Socket clients supply no evidence or executable paths.

The following exchange authorizes an opening proposal.

```json
{"schema":1,"call":"authorize","id":"73fc91e0-2c05-45a5-a048-1768fb18099b","revision":0,"host":"test-host","purpose":"quiet-host","operationId":"73fc91e0-2c05-45a5-a048-1768fb18099b","issuer":{"kind":"local-user"},"deadline":1796414400000,"expiresAt":1796414460000,"exemption":null,"releaser":null}
{"request":{"schema":1,"call":"authorize","id":"73fc91e0-2c05-45a5-a048-1768fb18099b","revision":0,"host":"test-host","purpose":"quiet-host","operationId":"73fc91e0-2c05-45a5-a048-1768fb18099b","issuer":{"kind":"local-user"},"deadline":1796414400000,"expiresAt":1796414460000,"exemption":null,"releaser":null},"authorized":true}
```

For `coverage`, the request has the same six context fields
(`schema, call, id, revision, host, purpose`). The reply has `request` and
`coverage`, as shown below.

```json
[{"harness":"codex","version":"fixture-1","mode":"interactive","configuration":"fixture","covered":true,"gaps":[]}]
```

For `observe`, the context is joined by `member` and `root` bindings,
`waits` as attachment IDs and process handles, `slots`, and the current
`evidenceRevision`. The reply has `request` and `observation`, as shown below.

```json
{"revision":2,"configuration":"fixture","refs":["test-worker-exited"],"fenced":true,"load":"drained","stopped":true,"ended":false,"discharged":false,"continued":null,"withheld":null,"missing":null,"root":null}
```

A `null` fence or load, or a `missing` reason, supplies incomplete evidence.
After close the verifier's discharge and continuation observations use the
close lifecycle revision. Active evidence fields stay sealed. A non-null
`continued` is `prior-work` or `after-prompt`. A non-null `withheld` names
an overlapping gate. Relay keeps the newest row evidence revision and
discards conflicting or older replies and results for a replaced binding.

Hold entries are bounded to 32 cohort and entrant rows, four waits per row,
32 extension replays, sixteen log rows and 512 KiB serialized. Bindings use
a 1536-byte representation limit and wait handles a 680-byte limit before
attachment framing. Coverage admits sixteen harness records. Text observations
and references use at most 256 UTF-8 bytes each, with four references per list.
Inventory overflow remains visible and preserves capacity to close and detach.
Launches are bounded to 32 open at once, a 680-byte serialized `launcher`
handle, a 256-byte `label` and sixteen log rows; a full table still admits
`leave`.

## Peer runs

A peer run joins two agent sessions on one task. It is a fold of notices in creation order, each entry's first log sequence (`src/peer/index.js`), with no store of its own. An entry's own `seq` moves when it is marked seen and orders nothing here. A run's notices carry `context.taskId` and the title `peer/1 <run uuid> <kind>`; all share the run's `expiresAt`, 7 days after it opens.

| Kind | `from` -> `to` | Text | Effect |
| --- | --- | --- | --- |
| `open` | lead -> itself | `{"process": Handle}` | Starts a run, if the task has no open one. |
| `join` | reviewer -> lead | `{"process": Handle}` | Binds the first other session to join as reviewer, for the life of the run. |
| `message` | either member -> the other | the message, 1 to 2,000 characters | Delivered to the other member and then marked seen. |
| `close` | a member, the user, or a session replacing a lead that is gone -> a member | the reason | Ends the run. |

A notice that does not fit the run when it was created is ignored: another run's, a third session's join or message, one to the wrong party, or a message from the user. The fold cannot check that a lead was gone, so it takes any `close` of the current run; the command posts one only for the parties above.

A delivery is written out before it is marked, so an interruption repeats a message with the same `seq` and `id`. Run one `wait` per session at a time: two at once can both print a message. Replacing a run leaves its unread messages undelivered. Readers therefore see only the bound peer.

`from` is asserted by the client, under the same same-user trust as the rest of the socket. `relay peer` always sets it from `whoami`, and the fold refuses what the roles do not allow, so a mistake cannot pass one session's words off as the peer's or the user's. A process of the same user that writes the socket directly can still forge a member's notice. `close` from outside any agent session counts as the user's; a process detached from a Claude Code, Codex, agy or pi session is refused because it still carries that session's variables (for pi, `PI_SESSION_ID`, set for its shell tool only).

Claude Code, Codex, agy and pi sessions can hold a role (`UNSUPPORTED_HARNESS` for the others). Run the commands from the harness's own shell tool; a `!` command in pi resolves no session (`MISSING_HINT`). A `wait` runs as a background command in interactive Claude Code and agy, whose exit wakes the session, and as one blocking foreground command in Codex and pi. A Codex worker thread is refused (`WORKER_SESSION`). An agy subagent has a session row of its own in its root's process: one in the lead's process cannot join (`SAME_SESSION`), but nothing refuses a subagent that opens a run or joins another process's. Its row goes when it stops while its process lives on, so it keeps the role and is never seen as gone until someone closes the run. Run the commands from the root conversation. Inbox readers at v0.7.0 and earlier quarantine an entry with an agy party, and those at v0.6.0 and earlier one with a pi party; a quarantined notice drops out of its run.

A peer is gone only when its bound process is confirmed dead and the registry shows its session in no live process. Unknown liveness, including a row with no process, never ends a run. A session replaced inside a live process (Claude Code `/clear`, Codex, agy or pi `/new`) is not seen as gone: its peer times out, and the user ends the run with `relay peer close`. When an open run's lead is gone, another session may open a new run, which first closes the old one.

Peer notices are ordinary inbox entries. `relay inbox list` shows them; the phone adapter receives notices and does not show them.

## HTTP protocol and guard

HTTP (`src/serve/http.js`) is off unless `RELAY_HTTP_PORT` (`1..65535`) is set, and always binds IPv4 loopback (`127.0.0.1`). `RELAY_SERVE_HOST` and `RELAY_SERVE_LOGIN` must be set together and require `RELAY_HTTP_PORT`; `RELAY_CLIENT_DIR`, if set, must be an absolute path and also requires `RELAY_HTTP_PORT`.

Every path, including static assets, is guarded:

- Any header starting with `X-Forwarded-`, `Tailscale-User-Login`, or `Tailscale-Funnel-Request` marks the request as proxied. Proxied requests require `Tailscale-User-Login` and `Host` to match `RELAY_SERVE_LOGIN` and `RELAY_SERVE_HOST` exactly, and must not carry `Tailscale-Funnel-Request`.
- Unproxied requests must have a loopback `Host` (`127.0.0.1`, `localhost`, or `[::1]`) on `RELAY_HTTP_PORT`.
- Guard failure returns `403 FORBIDDEN`.
- Every `POST` and `PUT` requires `Content-Type: application/json`, a body of at most 64 KiB (`413 TOO_LARGE` if exceeded, `415 UNSUPPORTED_MEDIA` if non-JSON), and an exact `Origin`: `https://<RELAY_SERVE_HOST>` for proxied traffic or `http://<Host>` for loopback traffic.
- The server assigns `surface: 'phone'` to proxied answer/defer requests and `surface: 'desktop'` to local loopback requests, overriding client-supplied surface values.

| Method and path | Request / response |
| --- | --- |
| `GET /v1/inbox?since=<seq>` | `{seq, entries}`; `since` must be a nonnegative safe integer in canonical decimal form, with no sign or leading zeros (`400 INVALID_INPUT` otherwise). |
| `GET /v1/inbox/<id>` | `{entry}`, including terminal entries (`404 NOT_FOUND` if absent). |
| `POST /v1/inbox/<id>/answer` | `AnswerBody` -> `200 {entry}`, or `409 {error: {code, message}, entry}` plus winning `answer` or expected `revision`. |
| `POST /v1/inbox/<id>/defer` | `DeferBody` -> `200 {entry}`, or `409 {error: {code, message}, entry}`. |
| `GET /v1/events` | SSE stream; `entry` events carry full entries with `id: <seq>` (resumed via `Last-Event-ID` or `?since=`, defaulting to `0`), and `presence` events carry no `id`. |
| `GET /v1/presence` | `{presence}`. |
| `PUT /v1/presence` | `{mode: "here" \| "away"}` -> `{presence}`. |
| `GET /v1/agents` | `{agents: [{id, harness, project, state, scope, root?}]}` for display; `root` is present only on a row that records one (a Codex worker). |
| `GET /...` | Read-only static files from `RELAY_CLIENT_DIR` when configured. |

## Claude Code question route

`relay ask --harness claude-code [--handback] PreToolUse|PostToolUse` (`src/routes/claude-code.js`) bridges Claude Code `AskUserQuestion` tool calls to `relay serve`:

- **Exit codes:** `relay ask` exits `0` on all runtime failures (stdout is the hook reply; runtime errors emit a `relay:` diagnostic on stderr and pass through with empty stdout so the native terminal UI handles the question) and exits `2` on argv usage errors.
- **`PreToolUse` reply encoding:**
  - When an answer is delivered (`outcome: 'answered'`), `allowReply` returns `hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { questions, answers } }`, where `updatedInput.answers` maps each question's prompt text to the selected option label(s) or free text.
  - When declined (`outcome: 'declined'`), `allowReply` returns `permissionDecision: "allow"` with `updatedInput: { questions, answers: {} }` and `additionalContext: "The user declined to answer AskUserQuestion in the relay inbox."`
  - When released via `--handback` (`state: 'released'`) or passed through while `presence` is `'here'`, `relay ask` exits `0` with empty stdout.
  - When withdrawn, expired, or `undeliverable` without `--handback`, `denyReply` returns `permissionDecision: "deny"` with a `permissionDecisionReason` explaining that the question closed in the relay inbox and the agent should not retry or wait.
- **`PostToolUse` receipt confirmation:** Reads `tool_response.answers` (or `tool_input.answers`) and sends `confirm` to `relay serve`.
- **Duplicate question text refusal:** Because Claude Code keys `tool_input.answers` and `tool_response.answers` by prompt text (`question`), an `AskUserQuestion` call carrying duplicate `question` text within the same form fails `toQuestion` with `INVALID_INPUT` (`AskUserQuestion carries duplicate question text`), logs a diagnostic on stderr, and passes through to the native terminal UI even while presence is `'away'`.
- **Capability gate:** `docs/evidence/claude-code-answer-routes.json` records the five passing capability rows (`terminal-answer`, `deny-stops`, `receipt`, `release`, `under-denial`) for Claude Code `2.1.332` (initial user-present tailnet acceptance passed phone answer, phone defer, and desk withdrawal at `2.1.296`). Installing the route via `relay install --harness claude-code ... --with ask` requires this evidence file (see [`inbox-service.md`](runbooks/inbox-service.md#installing-the-question-route); for re-probing an upgraded version, see `docs/runbooks/answer-route-probes.md` in the repository).

## Codex question route

`relay serve` includes an opt-in, exact-version (`0.166.0`) Codex `app-server` connector (`src/routes/codex.js`, `src/serve/codex/*.js`) for `item/tool/requestUserInput` calls:

- **Activation and admission:** Off unless all four environment variables are set: `RELAY_CODEX_BIN`, `RELAY_CODEX_HOME`, `RELAY_CODEX_SOCKET`, and `RELAY_CODEX_EVIDENCE` (pointing to `docs/evidence/codex-question-0.166.0.json`). Startup verifies the binary version (`0.166.0`) and evidence record (`CODEX_DISABLED` diagnostic when disabled or mismatched).
- **Thread join and projection:** Joins admitted `Active` threads holding `WaitingOnUserInput` flags and maps `requestUserInput` questions into the inbox while presence is `'away'`. Public responses project a connector-owned Codex entry's route to `{ handback: true, waiter: null }` and omit private rollout paths, terminal proof, and connector generation metadata.
- A complete loaded-thread scan evicts state for unloaded threads. Daemon replacement discards the old thread state. Within a connection, a raced join suppresses further joins for that thread's observed waiting episode.
- **Observation and confirmation shape:** Codex's native answer map preserves full string arrays (`{ answers: Record<string, { answers: string[] }> }`, including empty arrays) in `observed` and `observations[].answers`, never flattened into Claude Code's string map. Moving `handed -> consumed` requires both the exact-call answer map and the observed protocol turn end. For re-probing Codex versions, see `docs/runbooks/codex-question-reproof.md` in the repository.
- Receipt readers check file identity and size around bounded asynchronous chunk reads. A read interrupted by reader shutdown supplies no receipt evidence. Retained entries can still receive rollout observations after their thread unloads.

## Failure modes

For `relay ask`, an `undeliverable` entry (including one replayed on waiter reattach) or a `handed` refusal with `UNDELIVERABLE` follows expiry handling: with `--handback`, `relay ask` exits `0` with empty stdout to release to the terminal UI; without `--handback`, it returns a `deny` hook reply so the agent does not wait.

| Codes | Meaning |
| --- | --- |
| `ALREADY_ANSWERED`, `ANSWERED` | A saved answer won; it is retained on `error.entry` / HTTP `409`. |
| `WITHDRAWN`, `EXPIRED`, `RELEASED`, `UNDELIVERABLE`, `RECEIVED` | The requested lifecycle action cannot run in that terminal state; `RECEIVED` is an acknowledged addressed notice. |
| `ADMISSION_DISABLED` | A new addressed question, addressed notice or broadcast while its service admission setting is off. |
| `STALE`, `INVALID_ANSWER`, `LOCAL_ONLY` | Artifact revision mismatch (`refusal:STALE` logged), invalid item values, or remote authorization answer. |
| `NOT_WAITER`, `NOT_ANSWERED`, `NOT_HANDED`, `NOT_SUPERSEDABLE` | Waiter handle mismatch on `ask`/`handed`, pending `take`, or transition precondition failure. |
| `ID_CONFLICT`, `NOT_FOUND`, `NOT_A_QUESTION` | Conflicting message content for an existing ID, missing entry/call, or wrong entry kind. |
| `NO_RUN`, `RUN_EXISTS`, `RUN_CLOSED`, `RUN_EXPIRED`, `NO_PEER`, `PEER_GONE`, `NOT_A_MEMBER`, `ROLE_TAKEN`, `SAME_SESSION` | `relay peer`: the task's run, or this session's place in it, does not allow the command. |
| `NO_SESSION`, `WORKER_SESSION`, `UNSUPPORTED_HARNESS`, `SESSION_GONE`, `MESSAGE_TOO_LONG`, `NOT_A_NOTICE` | `relay peer`: no agent session, a worker thread, an unsupported harness, a wait outliving its session, text over 2,000 characters; `seen` on a question. |
| `INVALID_MESSAGE`, `INVALID_INPUT`, `INVALID_REQUEST`, `UNKNOWN_OP` | Invalid message schema/party/timestamp, duplicate `AskUserQuestion` prompt text, invalid cursor/presence, or malformed socket frame. |
| `SERVE_RUNNING`, `SERVE_UNAVAILABLE`, `STORE_FAILED` | Existing live `relay serve`, unavailable `$STATE/serve.sock`, or failed durable write requiring restart. |
| `INVALID_CONFIG`, `INVALID_ENTRY`, `HARNESS_UNAVAILABLE`, `UNSUPPORTED_ROUTE`, `UNEXPECTED_STATE` | Invalid serve configuration, corrupt durable entry, failed harness probe, or unsupported route/state. |
| `FORBIDDEN`, `UNSUPPORTED_MEDIA`, `TOO_LARGE`, `INTERNAL`, `UNAVAILABLE` | HTTP guard rejection (`403`), non-JSON mutation (`415`), body > 64 KiB (`413`), internal fault (`500`), or shutdown (`503`). |

## Broadcast socket contract

All broadcast operations use the trusted same-UID local socket. As with
addressed questions, actor checks bind the named session and full process
handle against the registry. The CLI accepts local-user authority only outside
a native session with no detached native hint. Worker sessions use their own
registered binding. The ordinary inbox and phone endpoints omit these entries
from list/watch and do not expose or mutate them by ID.

| Operation | Fields besides `actor` | Authorized actor |
| --- | --- | --- |
| `broadcast.enter` | `id`, `revision`, `scope` | Bound entrant before its first covered write |
| `broadcast.open` | `id`, `proposal` | Bound issuer or local user |
| `broadcast.lookup` | none | Bound recipient, pending receipts only |
| `broadcast.read` | `id` | Exact recipient |
| `broadcast.received` | `id`, `revision`, `operationId` | Exact recipient |
| `broadcast.decide` | `id`, `revision`, `operationId`, `receiptId`, `decision`, `reason` | Exact recipient with that receipt |
| `broadcast.status` | `id` | Recipient for own row, issuer or local recovery for cohort |
| `broadcast.check` | `id`, `revision`, `operationId`, `recipient` | Recipient for own row, issuer or local recovery for a named row |
| `broadcast.close` | `id`, `revision`, `operationId` | Issuer or local recovery |

`id`, `operationId` and `receiptId` are UUIDs. A decision is `accept` with a
null reason or `decline` with a short reason. Check accepts a null recipient for
a self check or a full registered binding to identify the stored row. The
caller cannot supply a verifier verdict. Identical receipt or decision replay
returns its saved result. The CLI prints the receipt operation ID so it can be
passed to `accept` or `decline` as `--receipt-id`. Close seals new acquisition and replays the same close
when submitted with the original lifecycle revision and operation ID.

The CLI reads the open proposal from `relay broadcast open ID --file PATH`.
Every proposal includes `purpose` and a future epoch-millisecond `deadline`.
For `information` add `text` (up to 256 UTF-8 bytes, no control characters).
For `shared-subsystem` or `save-for-shutdown` add `scope`, `externalGaps`
and `exemption`. An exemption names a member, reason and releaser flag and
requires HQ authorization. Shutdown requires a null exemption. An agent
issuer without an authorized exemption is part of the ordinary cohort.

Information stops presenting to a row when that row receives it. It closes
on all issuance receipts, explicit withdrawal or expiry. The empty cohort
closes with no demonstrated delivery. Status distinguishes issuance members,
missing receipts and later registry arrivals. An information notice creates no
fence and requires no verifier. Strong acquisition expiry preserves outstanding
fences. A strong close requests discharge and authorizes no task resumption.

The existing `agent.attempt` reply stays `{ requests: [{id,sender}] }` without
opt-in. `includeBroadcasts: true` adds `broadcasts: [{id,purpose,issuer}]` as a
sibling. The issuer is tagged `{kind:"local-user"}` or
`{kind:"agent",agentId,process}`. Attribution survives issuer loss. The two lists
share four entries, the existing 8192-byte ceiling, one deadline and one Stop
continuation. Receipt comes from the bound action after reading the ID. The
subscriber keeps text out of the hook reply and uses a separate decision for
a writer hold. `relay addressed stop --include-broadcasts` opts in. This is a
separate candidate configuration requiring its own applicable route evidence
before installation.

### Strong verifier exchange

The service calls the executable named by `RELAY_HOLD_VERIFIER` outside the
inbox write queue. The operation has a one-second bound. Its schema-1 request
contains `call`, `id`, `revision`, `host` and `purpose`. Each reply echoes the
full request under `request`. Strong admission asks `authorize` at revision
zero with issuer, deadline, scope, exemption and external gaps. A positive reply
returns `authorized: true` and a bounded `configuration` identity.

An `observe` frame also binds the named scope, configuration, membership
revision, exact recipient `{agentId,process}`, and `permitted` observation
(`acquire` or `discharge`). The verifier supplies an `observation` with its
monotonic evidence `revision`, `configuration`, epoch-millisecond `observedAt`,
bounded `refs`, `park` disposition (`all`, `empty` or null), verified
`resources` and resumable `handoff` flags, `fence` (`entry`, `sustained`,
`lost` or null), `discharged` and a `missing` reason or null. HQ verifies
request-linked Tasks parks and resource cleanup. Relay retains historical
receipt, decision, park, first quiescence and release separately and records
the requester with each retained HQ result.

For current aggregate status, `coverage` binds scope, configuration and
membership revision and returns a `coverage` object with monotonic `revision`,
`observedAt`, `complete`, `refs` and `gaps`. For overlapping checks of the
same scope and membership, the highest valid HQ revision supplies coverage.
Relay uses request order for replies without valid evidence. A positive
coverage reply needs evidence references and no gaps. The report accounts for the captured issuance cohort,
registered entrants, any unregistered arrivals, and external writers. An
entry fence alone cannot count as a park or as currently held. Strong evidence
expires from the current view after 30 seconds and must be revalidated after
restart. An old observation cannot overwrite a newer result, restore a
sealed acquisition, or attest discharge for an earlier lifecycle revision.
The verifier or socket being unavailable yields incomplete status. HQ retains
responsibility for fencing while evidence is unavailable.

The service bounds a strong hold to 16 combined issuance and entrant rows,
24 KiB of encoded JSON per row, 2 KiB per milestone or refresh slot, and
128 KiB for entry fields and framing outside those rows. Encoded bytes
include JSON escaping and delimiters. A capacity refusal names a coverage
gap and permits no covered write.
Strong issuance also refuses with `HOLD_CAPACITY` when the registry cannot
be read or a registered session has no verifiable process binding, since
release is verified row by row. An entrant refused at capacity remains a
coverage gap on the record but does not keep a closed hold from settling:
Relay never bound that writer, and HQ keeps it at its own fence. The entry registration reply records the
entrant; HQ still decides whether a write is authorized. A close is followed
by an independent discharge check for each binding, including an idle
recipient that never acknowledged. Releasing one request preserves other
applicable holds and completed parks.
