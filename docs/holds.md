# Quiet-Host Holds and Broadcasts

Type: protocol, data model; document types 1.

This document covers the `quiet-host.` and `broadcast.` operations on `relay serve`'s private local socket: who may call each one, what it records, the exchanges with the HQ verifier, the stored hold, launch and broadcast entries, and the errors a caller can receive. The protocol is currently unversioned; stored entries and verifier requests carry `schema: 1`. [questions.md](questions.md) defines the socket framing and the inbox these entries share, [api.md](api.md) the CLI commands for [quiet-host holds](api.md#quiet-host-holds) and [broadcasts](api.md#local-broadcasts), and [`inbox-service.md`](runbooks/inbox-service.md) how to operate the service.

## Quiet-host socket contract

A `kind: "hold"`, `purpose: "quiet-host"` entry uses the inbox's durable
sequence and a separate lifecycle revision. Ordinary inbox, phone and joined
peer operations have no access to holds. Issuance records one registry snapshot
identity. Later arrivals and replacement processes receive their own rows.
A guard lookup reconciles its exact registry identity before returning a
positive obligation.

The `quiet-host.` socket prefix provides these operations over the ordinary
[request/response frame](questions.md#local-socket-protocol). Session actors use an exact `{agentId, process}`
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
exactly as for holds. The caller supplies `id` (a UUID reused on retry),
`launcher` (the full handle of a process alive at `enter`) and `label`; Relay
writes the rest of the [launch entry](#launch-entries).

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

## Broadcast socket contract

All broadcast operations use the trusted same-UID local socket. As with
[addressed questions](questions.md#addressed-socket-operations), actor checks bind the named session and full process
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

## Stored entries

Holds, launches and broadcasts are entries in the same store as questions and
notices. They extend the `EntryFrame` in [questions.md](questions.md#messages-and-entries)
and use the process `Handle` in [registry.md](registry.md#state-layout-and-agentsjson).
Every entry carries `schema: 1`.

Rules shared by every record below:

- Every field is required, and an unknown field is refused, at each level.
- Text is nonempty, has no control characters and takes at most 256 UTF-8 bytes.
  IDs, operation IDs and attachment IDs are UUIDs. Times are epoch milliseconds,
  and times and revisions are nonnegative integers.
- `log` keeps the newest sixteen rows, so it can start after the entry's creation.
  The last row's `seq`, `at` and `state` equal the entry's `seq`, `updatedAt` and
  `state`.
- An entry that breaks a rule here is `INVALID_ENTRY`. A write fails and changes
  nothing; a service start moves the file to `inbox/rejected/`.

```ts
type LocalUser = { kind: 'local-user' };
type PeerMember = { agentId: string; process: Handle }; // one exact session; at most 1536 bytes
type Actor = LocalUser | PeerMember;
type Live = 'alive' | 'gone' | 'unknown';
type Exemption = {
  member: PeerMember;  // the session allowed to keep working
  reason: string;
  releaser: boolean;   // quiet-host: whether that session may also close the hold
};
```

### Quiet-host hold entries

```ts
type HoldEntry = EntryFrame & {
  kind: 'hold';
  purpose: 'quiet-host';
  state: 'active' | 'closed';
  issuer: LocalUser;
  host: string;
  openedAt: number;
  deadline: number;              // when the host should be quiet
  initialExpiry: number;         // the expiry given at open
  expiresAt: number;             // the current expiry
  extensions: { id: string; expiresAt: number; revision: number }[]; // at most 32, oldest first
  revision: number;              // lifecycle revision: 1 at open, one more per extension and for the close
  close: { revision: number; at: number; actor: Actor | 'service'; reason: 'explicit' | 'expiry'; operationId: string | null } | null;
  exemption: Exemption | null;
  exemptLive: Live | null;       // the exempt session at the last reconciliation
  snapshot: string | null;       // registry "<generation>:<revision>" at open; null when it could not be read
  rows: HoldRow[];               // at most 32
  coverage: { harness: string; version: string; mode: string; configuration: string; covered: boolean; gaps: string[] }[] | null;
                                 // HQ's latest coverage, at most 16; null without a valid reply
  gaps: string[];                // at most 4; always empty today
  overflow: boolean;             // a session could not be given a row
  inventoryUnavailable: boolean; // the registry could not be read at the last reconciliation while active
  acquiredAt: number | null;     // first time, by the deadline, that the verdict was "all quiet"
  deadlineMissed: boolean;       // the deadline passed before that
};
```

- `deadline` is at most `initialExpiry`, which is later than `openedAt`.
- Extensions have distinct IDs, each expiry is later than the one before, and
  their revisions count up from 2. `expiresAt` is the last extension's expiry, or
  `initialExpiry` without one.
- `close` is null exactly while the hold is `active`, and `close.revision` equals
  the closed entry's `revision`. An `expiry` close has `at` equal to `expiresAt`,
  `actor: "service"` and a null `operationId`. An `explicit` close is earlier than
  `expiresAt`, has an `operationId`, and names the local user or the exempt session
  when its `releaser` is true.
- `exemptLive` is null exactly when `exemption` is. `coverage` names each harness once,
  with at most four `gaps` each.
- Log causes are `open`, `membership`, `coverage`, `observe`, `received`, `attach`,
  `detach`, `extend`, `launches`, `explicit` and `expiry`.
- The 30-day retention starts to apply once the hold is closed, `overflow` and
  `inventoryUnavailable` are false, and each row is `gone` or discharged. A
  discharged row that had a wait or was stopped also needs a `continued` value.

```ts
type HoldRow = {
  agentId: string;
  process: Handle | null;        // null when the registry had no usable handle; live is then "unknown"
  source: 'issuance' | 'entrant'; // registered when the hold opened, or later
  root: PeerMember | null;       // a worker's root session
  live: Live;
  receivedAt: number | null;     // when the session acknowledged the hold
  waits: { id: string; process: Handle }[]; // attached waits: at most 4, distinct IDs, 768 bytes each
  waited: boolean;               // a wait was attached while the hold was active
  woke: boolean;                 // a detach acknowledged the recorded close
  observation: HoldObservation | null; // HQ's newest valid observation
  unavailable: boolean;          // the last HQ check gave no valid observation
};
type HoldObservation = {
  revision: number;              // HQ's evidence revision, at least 1
  configuration: string;
  refs: string[];                // evidence references, at most 4
  fenced: boolean | null;        // whether new work is refused; null when not known
  load: 'drained' | 'busy' | null;
  stopped: boolean;              // the guard refused this session at least one start
  ended: boolean;                // the turn has ended
  discharged: boolean;           // the closed hold no longer binds the session
  continued: 'prior-work' | 'after-prompt' | null; // how work resumed after the close
  withheld: string | null;       // another gate that still holds the session
  missing: string | null;        // why evidence is incomplete
  root: PeerMember | null;
};
```

- An observation with any evidence needs at least one entry in `refs`. One without
  evidence needs a `missing` reason. Evidence is any non-null or true field among
  `fenced`, `load`, `stopped`, `ended`, `discharged`, `continued`, `withheld` and `root`.
- A non-null `continued` needs `discharged: true` and `withheld: null`.

### Launch entries

```ts
type LaunchEntry = EntryFrame & {
  kind: 'launch';
  purpose: 'quiet-host';
  launcher: Handle;              // a process that outlives the launched work; at most 680 bytes
  label: string;                 // display text; carries no authority
  state: 'open' | 'ended';
  live: Live;                    // the last probe of launcher
  enteredAt: number;
  endedAt: number | null;
  end: 'left' | 'launcher gone' | null;
};
```

`endedAt` and `end` are null exactly while the launch is `open`, and `endedAt` is
never before `enteredAt`. `live` is `gone` exactly when `end` is `launcher gone`.
Log causes are `enter`, `live` and `end`. [Launch admission](#launch-admission)
describes the lifecycle.

### Broadcast entries

```ts
type BroadcastFrame = EntryFrame & {
  kind: 'hold';
  state: 'active' | 'closed';
  issuer: Actor;
  host: string;
  openedAt: number;
  deadline: number;              // later than openedAt; ends delivery, or acquisition for a strong hold
  revision: 1 | 2;               // lifecycle revision: 1 while active, 2 once closed
  membershipRevision: number;    // 1 at open, one more per entrant
  close: { revision: 2; at: number; actor: Actor | 'service';
    reason: 'received' | 'empty' | 'expiry' | 'withdrawn' | 'explicit'; operationId: string | null } | null;
  snapshot: string | null;       // registry "<generation>:<revision>" at open; null when it could not be read
  rows: BroadcastRow[];
  gaps: string[];                // a strong proposal's externalGaps, at most 4; empty for information
  overflow: boolean;             // a session or entrant could not be given a row
  inventoryUnavailable: boolean; // the registry could not be read at open
};
type InformationEntry = BroadcastFrame & { purpose: 'information'; text: string };
type StrongHoldEntry = BroadcastFrame & {
  purpose: 'shared-subsystem' | 'save-for-shutdown';
  scope: string;                 // what sessions must stop writing to
  configuration: string;         // the identity HQ returned when it authorized the hold
  exemption: Exemption | null;   // always null for save-for-shutdown
  acquisitionEnded: boolean;     // the deadline passed while the hold was active
  acquiredAt: number | null;     // when every writer was first verified held, before the deadline
};
type BroadcastEntry = InformationEntry | StrongHoldEntry;
```

- An information broadcast has at most 32 rows, all from `issuance`, and its
  `membershipRevision` stays 1. A strong hold's row and byte bounds are under
  [Strong verifier exchange](#strong-verifier-exchange).
- `close` is null exactly while the broadcast is `active`. The issuer or the local
  user closes an information broadcast as `withdrawn` and a strong hold as
  `explicit`, each with an `operationId`. Relay closes only information broadcasts
  itself, with `actor: "service"` and a null `operationId`: `empty` without rows,
  `received` once every row has a receipt, or `expiry` with `at` equal to `deadline`.
- Log causes are `open`, `attempt`, `received`, `decision`, `entrant`,
  `entry-overflow`, `check`, `acquired`, `acquisition-deadline` and the close reasons.
- The 30-day retention starts to apply once an information broadcast is closed. A
  strong hold also needs `inventoryUnavailable` false and every row `released`.

```ts
type BroadcastRow = {
  agentId: string;
  process: Handle | null;        // null when the registry had no usable handle
  source: 'issuance' | 'entrant';
  route: string | null;          // how Relay could present the request, as display text
  attemptedAt: number | null;    // when it was presented at a Stop, before the deadline
  received: Milestone<{ received: true }> | null;
  decision: Milestone<{ accepted: boolean; reason: string | null }> | null; // reason is null exactly when accepted
  parked: Verified<BroadcastObservation> | null;      // first verified park after accepting
  quiescent: Verified<BroadcastObservation> | null;   // first time verified as held
  released: Verified<BroadcastObservation> | null;    // HQ's discharge after the close
  observation: Verified<BroadcastObservation> | null; // HQ's latest evidence before the close
  invalidation: Verified<{ reason: string; observation: BroadcastObservation | null }> | null;
                                 // latest check that gave no usable evidence, or found a held row no longer held
};
type Milestone<T> = {
  operationId: string;           // the request that recorded it
  digest: string;                // SHA-256 in lowercase hex, which tells a replay from a conflict
  at: number;
  revision: 1 | 2;               // the broadcast's lifecycle revision then
  result: T;
};
type Verified<T> = Milestone<T> & {
  requestedBy: Actor;            // who asked for the check
  outcome: 'unknown'             // no usable evidence
    | 'incomplete'               // evidence short of an entry fence or a verified park
    | 'entry-fenced'             // an entry fence, without a verified park
    | 'parked'                   // an accepted decision and a verified park
    | 'quiescent'                // held: a park that also meets the quiescent rules below
    | 'released';                // discharged after the close
};
type BroadcastObservation = {
  revision: number;              // HQ's evidence revision, at least 1
  configuration: string;         // matches the hold's configuration
  observedAt: number;
  refs: string[];                // evidence references, at most 4
  park: 'all' | 'empty' | null;  // the session's tasks are parked, or it had none
  resources: boolean;            // its resources are cleaned up
  handoff: boolean;              // its work can be resumed
  fence: 'entry'                 // the guard refuses the session's new covered writes
    | 'sustained'                // HQ has established that this lasts until the close
    | 'lost'                     // guard coverage was lost, such as by a configuration change
    | null;                      // no fence evidence
  discharged: boolean;           // HQ has released the session
  missing: string | null;        // why evidence is incomplete
};
```

- Each pair of `agentId` and `process` has one row. A row with a null `process` has
  no milestones, and an information row has none but `received`.
- `received`, `decision`, `parked` and `quiescent` come in that order, all before
  the deadline. `parked` needs an accepted decision and a non-null `park`.
- `quiescent` also needs `fence: "sustained"`, `resources: true` and
  `missing: null`, and `handoff: true` for `save-for-shutdown`.
- `released` is recorded at or after the close, with `revision: 2`,
  `discharged: true` and `missing: null`. No other milestone's observation is
  discharged, except one kept in `invalidation`.
- An observation with positive evidence (`park`, `resources`, `handoff`, an
  `entry` or `sustained` fence, or `discharged`) needs at least one entry in `refs`.
  One without needs a `missing` reason. A discharged one has a null `fence` and a
  null `missing`.
- Each milestone's `at` is between `openedAt` and `updatedAt`, and no revision 1
  milestone is later than the close. An observation's `observedAt` is not later than
  its milestone's `at`, and in `released` not earlier than the close.
- Milestones in a row have distinct `operationId`s, except those one check recorded
  together, so a decision cannot reuse its receipt's ID.

## Failure modes

A refusal uses the ordinary `{reqId, ok: false, error: {code, message}}` reply. An unexpected field on either prefix is `INVALID_REQUEST`, as is a second `quiet-host.wait` or a second watch on one connection. Service-wide codes are in [questions.md](questions.md#failure-modes), and the CLI's handling of `enter` refusals is in [api.md](api.md#quiet-host-holds).

| Quiet-host code | Meaning |
| --- | --- |
| `INVALID_INPUT` | Malformed ID, actor, time, exemption, launcher or label; a deadline and expiry out of order or past; or an extension that is not later than the current expiry. |
| `NOT_FOUND` | No quiet-host hold or launch has this ID. |
| `FORBIDDEN` | HQ denied the authorization, the actor lacks the operation's authority, its binding cannot be confirmed, or it has no row. |
| `BINDING_UNCONFIRMED` | The guard's session, the exempt session, the wait process or the launcher cannot be confirmed alive with its recorded identity. |
| `VERIFIER_UNAVAILABLE` | No valid HQ answer to an `open` or `extend` authorization. Nothing is written. |
| `ID_CONFLICT` | The request, extension, attachment or launch ID already names something different. |
| `STALE_HOLD` | The hold's revision changed or it closed before an extension, authorization finished after the expiry, or a `detach` named a revision other than the recorded close. |
| `CAPACITY` | No free wait slot, extension record, binding row or open launch. |
| `LOOKUP_CHANGED` | Holds or membership kept changing while the service reconciled them. |

| Broadcast code | Meaning |
| --- | --- |
| `ADMISSION_DISABLED` | `open` while broadcast admission is off. |
| `INVALID_INPUT` | Malformed ID, actor, proposal or decision reason, or an `open` deadline that has passed. |
| `NOT_FOUND` | No broadcast has this ID, or the `read`, `status` or `check` recipient has no row. |
| `FORBIDDEN` | HQ denied the authorization, the actor lacks the operation's authority, a receipt comes from a session with no row, or a decision names a receipt that is not the recipient's. |
| `BINDING_UNCONFIRMED` | The actor's or exempt member's session binding cannot be confirmed. |
| `VERIFIER_UNAVAILABLE` | No valid HQ answer to a strong hold's authorization. Nothing is written. |
| `ID_CONFLICT` | The broadcast ID already names different content, or a `check` operation ID was used for another action. |
| `HOLD_CAPACITY` | The cohort is too large, cannot be read or has a session without a verifiable binding; or an entrant cannot be recorded, so its scope stays fenced. |
| `ACQUISITION_EXPIRED` | The deadline passed before the authorization, or a strong hold's receipt or decision, was recorded. An information broadcast closes at its deadline, so a late receipt is `CLOSED_HOLD`. |
| `CLOSED_HOLD` | The broadcast closed before the receipt, decision or close. |
| `STALE_HOLD` | The lifecycle revision, scope, membership or recorded decision no longer matches the request. |
| `HOLD_CONFLICT` | A different receipt or decision is already recorded, the decision reuses the receipt's operation ID, or HQ sent different evidence under a revision it had used. |
| `UNSUPPORTED_ROUTE` | `decide`, `check` or `enter` on an information broadcast. |
