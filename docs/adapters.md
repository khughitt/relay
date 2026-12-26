# Harness Adapters, Hook Dispatch, and Model Resolution

Type: data model, protocol; document types 1.

`relay` normalizes native hook payloads from Claude Code, Codex, `agy`, and pi into a schema-1 transient `Event` for the registry and a schema-2 `HookEvent` for subscribers, resolves the owning session process handle from the OS process tree, dispatches guards and observers within a bounded budget (`relay hook`), and resolves verified Codex and agy call models and effort from harness records (`relay model --harness codex|agy`). See [api.md](api.md) for package exports and [registry.md](registry.md) for `$STATE/agents.json` publication rules.

## Transient event contract

```ts
type EventKind = 'session-start' | 'prompt' | 'before-tool' | 'activity' | 'idle'
  | 'needs-input' | 'needs-approval' | 'turn-end' | 'turn-error' | 'session-end';
type Event = {
  schema: 1;
  kind: EventKind;
  harness: Agent['harness'];
  nativeEvent: string;
  agentId: string;
  sessionId: string;
  root?: string;         // Codex worker events only
  cwd: string;
  stopHookActive?: boolean;
  background?: { agents: number; other: number } | null; // Claude Code Stop only; null: reported but unreadable
  tool: null | { name: string; input: Record<string, unknown>; command: string | null };
};
```

All fields on `Event` are required except `stopHookActive`, `root` (present only on Codex worker events), and `background` (present only on Claude Code `Stop` events when `background_tasks` is present; `null` when present but unreadable). Native input (`normalizeEvent` in `src/protocol.js`) must supply a nonempty `session_id`, an absolute `cwd`, and an optional boolean `stop_hook_active`. A supplied `hook_event_name` must match the `nativeEvent` argument (`Notification` subtypes match base `Notification`). `PreToolUse` requires a nonempty `tool_name` and object `tool_input`; other events carry `tool: null`. Only canonical `Bash` with a string `command` extracts shell source into `tool.command` for Claude Code and Codex (`apply_patch.command` is patch text and yields `command: null`; `agy` translates `run_command` as described below).

## Hook events

Subscribers receive a schema-2 `HookEvent` (`src/adapters/hook-event.js`), separate from the registry `Event` above:

```ts
type Fact<T> = { status: 'valid'; value: T } | { status: 'missing' } | { status: 'invalid' };
type HookKind = 'session-start' | 'prompt' | 'before-tool' | 'after-tool' | 'tool-error' | 'activity' | 'idle'
  | 'needs-input' | 'needs-approval' | 'turn-end' | 'turn-error' | 'session-end'
  | 'child-start' | 'child-stop' | 'model-change' | 'compact-start' | 'compact-end';
type HookEvent = {
  schema: 2; kind: HookKind; harness: 'claude-code' | 'codex' | 'agy' | 'pi'; nativeEvent: string;
  cwd: string;                       // absolute; the native cwd, or the invoking cwd for agy Stop only
  identity: Fact<{ agentId: string; sessionId: string; root?: string }>;
  facts: Record<string, Fact<unknown>>;   // only the members applicable to this event (below)
  tool: null | { name: Fact<string>; id: Fact<string> };   // tool events only
  private: Record<string, Fact<unknown>>; // applicable private fields (below)
};
type RegistryAccess = { status: 'ready'; generation: string; revision: number }
  | { status: 'unavailable'; code: string } | { status: 'not-requested' };
type SubscriberEnvelope = { schema: 2; type: 'event'; subscriber: string; event: HookEvent; registry: RegistryAccess };
type ReconcileEnvelope = { schema: 2; type: 'reconcile'; subscriber: string; registry: RegistryAccess; reaped: string[] };
```

`missing` means the native payload has no such own property; a wrong type, invalid content or a value over its bound is `invalid`, and the rejected value is never copied. Nothing is truncated or coerced. The outer input stays at most 4 MiB of strict UTF-8 JSON whose top level is an object. Text bounds are UTF-8 bytes. An unsupported native event is `UNSUPPORTED_EVENT`; a missing or unusable session id or cwd, a mismatched `hook_event_name`, or an invalid before-tool name or non-object input is `INVALID_INPUT`. The one exception is `agy` `Stop`, whose policy must run even when cancellation arrives with unusable metadata: its identity may be `missing` or `invalid` and its cwd falls back to the invoking directory. `registryEventFor` then refuses (`INVALID_INPUT`), so no invented identity or wrong cwd reaches the registry.

| Native event | Harness | Hook kind | Registry effect |
| --- | --- | --- | --- |
| `SessionStart` | Claude, Codex, agy | `session-start` | the registry mapping above |
| `UserPromptSubmit` | Claude, Codex | `prompt` | the registry mapping above |
| `PreToolUse` | Claude, Codex, agy | `before-tool` | the registry mapping above |
| `Stop` | Claude, Codex, agy | `turn-end` | the registry mapping above, only with usable identity |
| `SessionEnd` | Claude, Codex | `session-end` | the registry mapping above |
| `StopFailure` | Claude | `turn-error` | the registry mapping above |
| `Notification:idle_prompt` / `:permission_prompt` | Claude | `needs-input` / `needs-approval` | the registry mapping above |
| `PermissionRequest` | Codex | `needs-approval` | the registry mapping above; no refusal channel |
| `PostToolUse` | Claude, Codex | `after-tool` | none |
| `PostToolUseFailure` | Claude | `tool-error` | none |
| `SubagentStart` / `SubagentStop` | Claude | `child-start` / `child-stop` | none; the parent session keeps its identity |
| `SubagentStart` / `SubagentStop` | Codex | `child-start` / `child-stop` | the existing worker `session-start` / `turn-end` projection |
| `PostModelSwitch` | Claude | `model-change` | none |
| `PreCompact` / `PostCompact` | Claude | `compact-start` / `compact-end` | none |
| pi events | pi | the registry kind above | the registry mapping above |

`agy` `PreInvocation` has no decoder until a native field fixture exists, and other Codex or `agy` equivalents have none until native evidence names their fields. Each adapter's `hookEvents` table holds this mapping; `events`, `stateForEvent` and `validateEvent` keep their registry meaning.

Each adapter declares the facts and private fields its native events provide.
The same declaration controls which fields a guard or observer can select.

Facts, by member (`small` text is at most 4096 bytes, ids 1024, paths 8192 and absolute):

| Fact | Native field | Events | Value |
| --- | --- | --- | --- |
| `stopHookActive` | `stop_hook_active` | Claude, Codex `Stop`, `SubagentStop` | boolean |
| `terminationReason` | `terminationReason` | agy `Stop` | small text |
| `executionNum` | `executionNum` | agy `Stop` | safe nonnegative integer |
| `fullyIdle` | `fullyIdle` | agy `Stop` | boolean |
| `childId` | `agent_id` | Claude `SubagentStart`, `SubagentStop`, `PreToolUse` | id; on `PreToolUse`, the subagent making the call, `missing` for the root agent |
| `agentType` | `agent_type` | Claude, Codex `SubagentStart`, `SubagentStop` | small text; Claude's empty summarizer type is valid |
| `model` | `model` | Claude, Codex `SessionStart` | small text |
| `fromModel`, `toModel` | `from_model`, `to_model` | Claude `PostModelSwitch` | small text |
| `compactionTrigger` | `trigger` | Claude `PreCompact`, `PostCompact` | small text |

Relay interprets none of the `agy` facts: the claim policy decides own-termination (`ERROR`, `USER_CANCELED`, `MAX_INVOCATIONS`, `MAX_FORCED_INVOCATIONS`, `MAX_TOKEN_BUDGET_EXCEEDED`, `TERMINAL_CUSTOM_HOOK`) and retry exemptions. `tool` comes from `tool_name` (nonempty, at most 256 bytes) and `tool_use_id`; on `agy`, from `toolCall.name` with `run_command` as `Bash`, and `id` is always `missing`.

Private fields, delivered to notices, to guards omitting `privateFields`, and to guards or observers only for the keys they select:

| Private key | Native field | Events | Bound |
| --- | --- | --- | --- |
| `toolInput` | `tool_input`; agy `toolCall.args` (`{ command: CommandLine }` for `run_command`, `{}` when absent) | tool events | object; 1 MiB serialized, depth 64, 65,536 JSON values, measured before projection |
| `command` | `tool_input.command`; agy `run_command` `CommandLine` | tool events | text, 256 KiB; never interpreted as shell |
| `durationMs` | `duration_ms` | Claude, Codex post-tool events | finite number, 0 to the safe-integer maximum |
| `toolResult` | `tool_response`, an object or (Codex) JSON text of at most 1 MiB | Claude, Codex `PostToolUse` | `{ taskName: Fact<id>, scheduledForMs: Fact<number>, id: Fact<id> }` from `task_name`, `scheduledFor` (epoch milliseconds) and `id`; no other result text |
| `failure` | `error`, `is_interrupt` | Claude `PostToolUseFailure` | `{ error: Fact<text 16 KiB>, isInterrupt: Fact<boolean> }` |
| `prompt` | `prompt` | Claude, Codex `UserPromptSubmit` | text, 1 MiB |
| `backgroundTasks` | `background_tasks` | Claude `Stop` | at most 1024 `{ type, status }`, each at most 256 bytes; unknown strings preserved |
| `sessionCrons` | `session_crons` | Claude `Stop` | at most 128 `{ id, prompt }` (id 1024, prompt 8192 bytes), 1 MiB in total |
| `transcriptPath` | `transcript_path`; agy `transcriptPath` | `SessionStart` | path |
| `scratchpadDir` | `scratchpad_dir` | Claude `SessionStart`, `PostModelSwitch` | path |

A before-tool event whose tool name is invalid, or whose tool input is not an object, fails as infrastructure (`INVALID_INPUT`). A before-tool input that is an object but crosses its structural bound is an `invalid` Fact: the event still publishes when no matching guard requires it (the registry event is the released one). Each matching guard validates only what it requires before spawning: a `before-tool` guard omitting `privateFields` checks `toolInput`; a `before-tool` or Claude Code/Codex `prompt` guard declaring `privateFields` checks its declared keys for `status === 'invalid'` while receiving `missing` keys as `{ status: 'missing' }`; `Stop` and `SubagentStop` guards always receive explicit `invalid` Facts without relay short-circuiting so policy exemptions run first. On post-tool events the same fields stay explicit Facts so an occurrence observer can count or diagnose without a false value. Private fields never enter registry state or another subscriber's envelope.

The synthetic fixture pairs in `tests/fixtures/hook-events/` (with `manifest.json` naming the consumer revisions each payload was derived from) cover every native event in these tables. Fixture coverage is decoding evidence only: live delivery on a given harness version and session mode is qualified separately.

## Session process handle and ancestry

Process inspection (`src/bus/proc.js` and `src/adapters/ancestry.js`) separates the session process from the terminal that displays it:

- `recordOf(pid)` returns `null` only for confirmed process absence and throws coded errors (`PROCESS_UNREADABLE`, `PROCESS_UNAVAILABLE`) for unreadable or malformed evidence.
- `ancestors(pid)` reads a fresh nearest-first chain including `pid` at index `0`, stopping before PID `1`, on process absence, or with a cycle error. Darwin takes one fresh `ps` table per walk; target probes read only the requested PID.
- `resolveSessionPid` takes the nearest ancestor after index `0` that is a process of the harness (`codex`, `agy`, `pi` or its RPC entry point `pi-rpc`, or for Claude Code `comm === 'claude'` or a version-shaped `comm` whose executable ends in `/claude/versions/<comm>`), with no terminal requirement. It returns `null` when there is none or when the nearest Claude Code process has `argv[1]` equal to `'daemon'` or `'bg-pty-host'`.
- `resolveTerminalPid` takes the nearest ancestor after index `0` that owns a terminal (`tty !== null`) and whose `comm` is the harness name (`pi-rpc` too for pi); for Claude Code, a version-binary process that owns a terminal also qualifies unless its parent has `argv[1]` equal to `'daemon'` or `'bg-pty-host'` (a background session whose terminal belongs to its host).
- `executableOf` is read only for a version-shaped `comm`, and `argvOf` only for the nearest Claude Code process and, in the terminal walk, the parent of a version-binary process that owns a terminal; an unreadable one throws `PROCESS_UNREADABLE`.
- A hook PID or shell session ID is never substituted for a missing harness process. The shared cross-harness ancestry test corpus is exported at `relay/fixtures/ancestry.json`.

`relay whoami` uses the same harness recognition in a separate strict walk
(`src/identity/walk.js`). It skips the caller, visits every ancestor including pid 1,
and stops at the nearest harness boundary. The matched adapter resolves the process role.
This keeps Claude's hosting role visible
instead of looking through a daemon or pty host for another session. A harness at
pid 1 with ppid 0 gives `HIDDEN_ANCESTRY`; a fully visible non-harness chain gives
`outside`. Vanished or unreadable ancestors, cycles, and the 64-level walk limit
fail with `PROCESS_UNREADABLE`. The boundary handle is read after the walk and its
start must still agree. Linux requires a readable boot id. Outside, hosting, hidden
and malformed-hint answers are settled before reading the registry. See the
[`whoami` contract](api.md#calling-session-relay-whoami) for native evidence,
consumer rules, failure stdout and Darwin's decoded-environment qualification.

## Event mappings

| Harness | Native event | Kind | Level | Refuse | Context |
| --- | --- | --- | --- | --- | --- |
| Claude, Codex, agy | `SessionStart` | `session-start` | `idle` | no | yes (Claude, Codex `additionalContext`; agy `injectSteps`) |
| Claude, Codex | `UserPromptSubmit` | `prompt` | `working` | yes | yes |
| Claude, Codex | `PreToolUse` | `before-tool` | `working` | yes | yes |
| agy | `PreToolUse` | `before-tool` | `working` | yes | no |
| Claude | `Notification:idle_prompt` | `needs-input` | reduce against prior | no | no |
| Claude | `Notification:permission_prompt` | `needs-approval` | `needs-approval` | no | no |
| Claude | `StopFailure` | `turn-error` | `error` | no | no |
| Codex | `PermissionRequest` | `needs-approval` | `needs-approval` | no | no |
| Codex | `SubagentStart` | `session-start` | `working` | no | no |
| Claude, Codex, agy | `Stop` | `turn-end` | `done` | yes (agy: `{"decision":"continue","reason"}` on exit 0) | no |
| Codex | `SubagentStop` | `turn-end` | `done` | yes | no |
| Claude, Codex | `SessionEnd` | `session-end` | remove | no | no |
| pi | `session_start` | `session-start` | `idle` | no | no |
| pi | `agent_start` | `activity` | `working` | no | no |
| pi | `agent_settled` | `turn-end` | `done` | no | no |
| pi | `agent_settled:aborted` | `idle` | `idle` | no | no |
| pi | `agent_settled:error` | `turn-error` | `error` | no | no |
| pi | `session_shutdown` | `session-end` | remove | no | no |

Unlisted events fail with `UNSUPPORTED_EVENT`; `kind` and `level` derive from each adapter's immutable table (`src/adapters/*.js`), and `Refuse` / `Context` come from each adapter's `replies` export.

### `agy` translation rules

`agy` (`src/adapters/agy.js`) refuses on `PreToolUse` only, with exit `0` and stdout `{"decision":"deny","reason":R}`; an allow reply is always empty stdout, never `{"decision":"allow"}` (which `agy` treats as auto-approval). `agy` hooks run with working directory `~/.gemini/config`, so `Event.cwd` comes from `workspacePaths[0]`. `sessionId` is `agy`'s `conversationId` (`agentId: "agy:<conversationId>"`), and `stopHookActive` is `executionNum > 0`. `agy`'s `run_command` reaches guards as tool `Bash` with `tool.input = { command: <CommandLine> }` and `tool.command` set; every other `agy` tool keeps `agy`'s own tool name and arguments (for example `view_file`), so `tools: ["Bash"]` covers shell commands only. `agy`'s default handler timeout is 30 s; raising it requires raising both the handler `timeout` and `--outer-ms`.

### pi translation rules

A host extension imports the named `bind` function from `relay/pi` and calls it from its default export. It supplies the absolute entry and subscriber paths. An optional absolute Node path pins the interpreter too. Direct execution of `bin/relay.js` uses `#!/usr/bin/env node` and therefore depends on `PATH`.

Install the wrapper alongside the selected Relay dependency. Replace the Node and digest-addressed file paths with the absolute paths for that release. The bin path resolves relative to the same package as the binding.

<!-- pi-wrapper -->
```js
import { fileURLToPath } from 'node:url';
import { bind } from 'relay/pi';

export default function extension(pi) {
  bind(pi, {
    node: '/usr/bin/node',
    bin: fileURLToPath(new URL('../bin/relay.js', import.meta.resolve('relay'))),
    subscribersPath: '/etc/relay/DIGEST/subscribers.json',
  });
}
```

In `pi` and `pi-rpc`, `bind` validates and captures the paths before registering callbacks. Invalid options throw `INVALID_CONFIG` synchronously. SDK hosts skip registration. Each event runs `relay hook --harness pi --subscribers FILE EVENT` without a shell, in order, with `session_id` and `cwd` as JSON input. The child reads the file on each event. A hook has a five-second limit. The extension returns nothing to pi and logs failures once to `$STATE/pi-extension.log`.

`sessionId` is pi's session id (`agentId: "pi:<session id>"`), which pi also gives its shell tool as `PI_SESSION_ID`. pi 1.1.0 was probed interactively on Linux, with an event log beside the registry (2026-11-25):

- `agent_start` opens each run, a retry included, and `agent_settled` always closes it. `before_agent_start` is not forwarded: it can precede a run that never starts.
- `agent_settled` says only whether the run was aborted. The extension adds `:aborted` from that and `:error` when the last assistant message of the run's final `agent_end` has `stopReason: "error"`.
- `/new`, `/resume` and `/fork` (and `/clone`) emit `session_shutdown` for the old session, await it, and then emit `session_start` with the new id in the same process. The old row is gone before the new one appears.
- `/reload` emits `session_shutdown` and `session_start` with reason `reload` and the same id. The extension ends nothing on that shutdown and waits for its queue, so the row stays; the start sets it `idle`, or `working` when the reload interrupts a run (possible outside the interactive `/reload`).
- Quitting mid-turn emits `session_shutdown` with no `agent_settled`. Nothing is forwarded after a shutdown.

A shutdown waits up to 1 s for queued hooks, then drops those not yet started. The one running and the `session_shutdown` hook still finish, so pi waits at most about 11 s when relay is stuck.

A pi started by another pi is its own process and row; `comm` is `pi` in interactive, print and `--mode rpc` runs, and `pi-rpc` in runs of pi's RPC entry point (source read). The extension does nothing in a process pi has not named so, such as a program embedding pi's SDK, and forwards nothing for a session that never emitted `session_start`. A pi that is killed leaves its row to the reaper. Removing the extension and reloading leaves the row until pi exits. Extension prompts (`ui_prompt_start`) have no mapping, so a session waiting on one shows its previous state. Darwin process naming is unverified for pi.

### Claude Code `Stop` `background_tasks` reduction

Claude Code `Stop`'s optional `background_tasks` becomes `Event.background` (`src/adapters/claude-code.js`). A readable report is an array of non-null, non-array objects with string `type` and `status`. Entries with status `'running'` or `'pending'` count toward `agents` for types `'subagent'`, `'workflow'`, `'teammate'`, or `'cloud session'`, and toward `other` for `'shell'` and `'monitor'`; housekeeping kinds (`'dream'`, `'auto-mode scan'`, `'memory import'`) do not resume the session, and neither they nor unverified or unmapped kinds (such as `'MCP task'`) are counted, so they cannot hide a real turn end. An empty list reports `{ agents: 0, other: 0 }`; an absent field omits `background`; any unreadable entry or non-array value reports `background: null` (which emits a `BACKGROUND_UNREADABLE` diagnostic). `session_crons` is unread, and entry text is never copied.

Claude Code reduces `level` using the row's previous state and the `Stop` event's background counts (first matching row applies):

| Level | Condition | Reduced `State` |
| --- | --- | --- |
| `done` (`Stop`) | `background.agents > 0` | `working` |
| `done` (`Stop`) | `background.other > 0` | `idle` |
| `needs-input` (`idle_prompt`) | no previous state | `idle` |
| `needs-input` (`idle_prompt`) | otherwise | the previous state |
| any | otherwise | the level |

A turn that ends with a shell or monitor still running reads `idle` rather than `done` because Claude Code resumes the session when that work finishes; the later `Stop` with nothing left running reads `done`. A long-lived shell or monitor (such as a dev server) keeps every finished turn on `idle` until it exits; approvals (`needs-approval`) and failures (`error`) are unaffected.

Claude Code sends `idle_prompt` once, about 60 s after any turn ends (`Stop` or `StopFailure`), whether or not the agent asked something, and not while a question, plan approval, permission dialog or MCP elicitation is open (observed on 2.1.346; on 2.1.348 for all but `StopFailure` and the permission dialog). It therefore never produces `needs-input`, and no other Claude Code event does. An open `AskUserQuestion` or `ExitPlanMode` dialog sends `permission_prompt` about 6 s after it opens and reads `needs-approval`; the notification does not name the tool.

For each event that sets a level, the registry row carries `background` as:

| `event.background` | Row's `background` |
| --- | --- |
| absent on `Stop` | none (the `background` key is dropped) |
| absent on other events | the previous row's `background`, if any |
| `{ agents, other }` | the event's object |
| `null` | none (the `background` key is dropped) |

Observers match on `event.kind` (which state reduction does not alter) and read the reduced `state` from the registry row at or after `registry.revision`.

### Codex worker rows and root retirement

A Codex payload carrying `agent_id` is a worker's event (`src/adapters/codex.js`): its `agentId` is `codex:<agent_id>`, its `sessionId` is `<agent_id>`, `scope` is `'worker'`, and `root` is `codex:<session_id>` (the root session's agent ID, never an immediate parent). `agent_id` must be nonempty text other than `session_id`; `SubagentStart` and `SubagentStop` require it, and any violation is `INVALID_INPUT`. `SubagentStop` refuses as `Stop` does (`{"decision":"block","reason":...}`, exit `2`). `tests/fixtures/registry-workers.json` is the shared schema-2 worker fixture.

Root retirement and worker lifecycle under shared process handles (`src/bus/transaction.js`):

- Every proven root Codex `SessionStart` retires other Codex session rows (`scope: 'session'`) on the same proven process in one publication, and removes `done` workers on that process whose `root` differs from the incoming root. Proof means equal non-null `Handle` values across all five fields (Linux requires a non-null `bootId`; Darwin's documented `null` is valid).
- Every unfinished worker (including `'working'` and `'needs-approval'`) survives a competing root `SessionStart` and keeps its original `root`, even when that root's row is gone. Worker `SubagentStart` never retires a root. Repeated starts keep workers of the same root; an explicit `SessionStart` may switch back to a previous root ID.
- A worker `SubagentStop` removes its row (or leaves it absent) when its `root` row is absent and a different Codex session row proves the same process as that event. Without that proof, `SubagentStop` stores `'done'` as usual. Other worker events still create or update the worker row without changing its `root`. A guard refusal returns before registry mutation, leaving all rows unchanged.
- `SessionEnd` removes its root and all worker rows naming that `root`. Confirmed process death prunes each row whose own `process` is dead, so a root and its workers on one proven process go together; a worker row stored with `process: null` probes `'unknown'` and is never pruned, so it outlives its root's prune until a `SessionEnd` removes it.
- Ordinary root events (`UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `Stop`) always upsert, so a missing or handle-less `SessionStart` can recover proof on a later event, and a retired live root returns on its next event.
- Retirement assumes **one active root at a time**, as in the captured TUI launches (where `/new`, `/resume`, and `/fork` keep the replaced root open in the same process). Daemon-hosted sessions sharing one process are unverified; if concurrent roots share a handle, each root `SessionStart` retires the others' rows while unfinished workers survive, a retired live root returns on its next event, and its workers' `SubagentStop` removes their rows meanwhile.

### `agy` conversation retirement and subagent rows

All `agy` registry rows carry `scope: 'session'` with no `root` field, because `agy` hook payloads carry no parent identifier (`src/adapters/agy.js`, `src/adapters/agy-conversation.js`, `src/bus/transaction.js`). When a long-lived `agy` process switches root conversations (`/new` or `/chat resume`) or spawns `invoke_subagent` children, all conversations on that process share the same proven `Handle`.

To distinguish root conversations from subagents without changing the schema-2 `Agent` contract, `classifyConversation` inspects `<app-data>/conversations/<conversationId>.db` read-only (`timeout <= 250 ms`, bounded by the remaining `deadline`):

- `<app-data>` resolves from `options.agyAppDataDir` (which `dispatchHook` extracts from `<appDataDir>/brain/<conversationId>` in `artifactDirectoryPath`), else `ANTIGRAVITY_APP_DATA_DIR`, else `$HOME/.gemini/antigravity-cli`.
- It reads `trajectory_metadata_blob` (`id = 'main'`, `.exa.cortex_pb.CortexTrajectoryMetadata` via `trajectoryRootOf`), requires field 6 (`root_conversation_id`) to be a lowercase UUID, and checks field 5 (`parent_conversation_id`): `root_conversation_id === <conversationId>` with no `parent_conversation_id` proves `'root'`; `root_conversation_id !== <conversationId>` with `parent_conversation_id` absent or a lowercase UUID other than `<conversationId>` proves `'subagent'`; any contradictory combination is rejected as `INVALID_RECORD`.
- When `trajectory_metadata_blob` is absent or has no `'main'` row, it falls back to `gen_metadata` (`idx ASC LIMIT 1` via `generationOf`), verifies field 20 `'cascade_id'` equals `<conversationId>`, and checks field 20 `'root_cascade_id'` (a required lowercase UUID: equal to `<conversationId>` proves `'root'`; a different UUID proves `'subagent'`).
- If `clock() >= deadline` before `statSync`, `importSqlite`, or `DatabaseSync`, `classifyConversation` throws `DEADLINE_EXCEEDED`. Any missing database, missing/empty table, unavailable `node:sqlite`, SQLite/I/O error (including busy timeout), or malformed/contradictory protobuf returns `{ kind: 'unknown', diagnostic }` with diagnostic code `AGY_CLASSIFICATION_UNAVAILABLE` rather than throwing.

Peer retirement runs under the registry lock only when at least one other `agy` row in `agents` shares the incoming event's non-null proven `Handle`, and on `PreToolUse` only when at least one such peer is in `'done'` or `'error'`:

- **`self.kind === 'subagent'`:** On `Stop`, the subagent removes its own row (`delete agents[event.agentId]`) instead of leaving a lingering `'done'` row alongside the live parent; if the row was already absent, `changed` stays `false`. On `SessionStart` and `PreToolUse`, no peers are retired and the subagent row upserts normally.
- **`self.kind === 'root'`:** On `SessionStart`, every same-process `agy` peer in `'done'` or `'error'` is retired immediately without opening its database, and up to `MAX_PEER_CLASSIFICATIONS = 4` unfinished peers (`'idle'`, `'working'`, `'needs-input'`, `'needs-approval'`) are classified (`1 + 4 = 5` database opens at `<= 250 ms` each, bounding worst-case SQLite wait to `<= 1250 ms` inside the `10 000 ms` registry budget at `agy`'s 30 s default outer timeout): proven `'root'` peers are retired, while `'subagent'` and `'unknown'` peers (and any unfinished peers past the cap, which emit `AGY_CLASSIFICATION_UNAVAILABLE`) are kept. On `PreToolUse` and `Stop`, every same-process `agy` peer in `'done'` or `'error'` is retired without opening peer databases, and unfinished peers are kept.
- **`self.kind === 'unknown'`:** Pushes `self.diagnostic` (`AGY_CLASSIFICATION_UNAVAILABLE`), retires no peers, and upserts `event.agentId` normally (failing closed against premature deletion).
- Retirement assumes **one active root conversation per `agy` process**, matching the `agy` TUI (`/new` and `/chat resume`). If two root conversations overlap on one `agy` process, a later root `SessionStart` retires the earlier root row, and any subsequent `PreToolUse` or `Stop` from the earlier root re-upserts its row and retires `'done'` / `'error'` peers on that handle.

## Model resolution

Model stamps follow one whitespace-free grammar:

```abnf
stamp   = harness [ "/" model [ "@" effort ] ]
harness = "claude-code" | "codex" | "agy" | "opencode"
model   = 1*( %x21-3F / %x41-7E ) ; printable, no space, no "@"
effort  = 1*( %x61-7A / DIGIT / "-" ) ; lowercase
```

The harness ends at the first `/`; model ids may contain `/` or `:`. An empty effort string counts as no effort. A model or effort outside the grammar produces an unverified answer with reason `unstampable`. agy's harness name is `agy`, never `antigravity`.

| Harness | Model | Effort | Source | Binding to the call |
| --- | --- | --- | --- | --- |
| `codex` | verified | when the turn records it | rollout `turn_context` (`payload.model`, `payload.effort`) | the call's binding process (below) started after the turn's record |
| `agy` | verified with readable ancestry and database access; sandbox limit below | when the generation carries a label with an effort; absent for subagents (probed) | conversation database `gen_metadata` | the generation that issued the call's step |
| `claude-code` | from relay's built-in hook effects ([Claude task provenance](#claude-task-provenance)), not through `relay model` | not stamped (ops-586742) | SessionStart and PostModelSwitch payloads | none: the env file is session-wide (follow-up relay-d519ef) |
| `opencode`, pi | not assessed | not assessed | none | none |

### Task provenance

`tasks` stamps a task's top-level `agent` (at creation) and `model` (at completion) in the [stamp grammar](#model-resolution). How each harness supplies them:

| Harness | Route | Limits | Owner of the gap |
| --- | --- | --- | --- |
| `codex` | Stamp-time resolution inside `tasks`: when `CODEX_THREAD_ID` is set, `tasks` runs `relay model --harness codex --json` once, bounded to 2 s, and records the verified stamp. Otherwise it records bare `codex` with a `model unverified: <reason>` (or `model resolver …`) warning. Relay sets no provenance variable for Codex. Qualified natively at Codex 0.171.0 | A command typed in the TUI (`!` escape) is bound like a tool call and takes the latest turn's model; between a `/model` switch and the next turn that is the previous model. A shell that outlives its turn, and its later children, resolve `earlier-turn` and stamp bare `codex`. Another harness started from a Codex shell keeps its own stamp only when the environment carries a matching one; otherwise it is stamped with its bare harness and `other-harness`. Inside the workspace-write sandbox an orphan is adopted by the sandbox helper and resolves through [call binding](#codex) (`unbound-call` or `earlier-turn`), never `no-harness` and never a model newer than its original call's. A relay that predates `source.nearest` degrades to bare `codex` with a warning | — |
| `claude-code` | relay's built-in hook effects ([Claude task provenance](#claude-task-provenance)) export `TASKS_AGENT`/`TASKS_MODEL` to shell commands and Claude subscriber children | Effects are advisory: a failed write leaves the previous state and adds a diagnostic, never a hook failure. The env file is session-wide, so a subagent on another model gets the parent's stamp. Effort is not stamped | relay-d519ef (per-child model), ops-586742 (effort) |
| `agy` | none: `tasks` records whatever `TASKS_AGENT` holds, usually bare `agy` | `relay model --harness agy` resolves models but nothing stamps from it automatically | relay-486502 |
| `opencode`, pi | none | no model resolution | relay-34289a (OpenCode) |

agy model identity requires readable process ancestry and access to the conversation database. On Linux with agy 1.5.2, a `--sandbox` probe returned `verified: false`, reason `not-under-agy` (relay exit `0`); the independent observer could not open the conversation database (exit `1`). This probe did not verify sandboxed model stamps.

`relay model --harness codex|agy` prints the stamp alone on stdout in pretty mode (the default). Capture with `$(relay model --harness agy --pretty)` (or `codex`) so `RELAY_FORMAT` cannot switch the format. `--json` prints one object with keys in this order:

```json
{"verified":true,"agent":"agy/gemini-4-argon@high","harness":"agy","model":"gemini-4-argon","effort":"high","effortReason":null,"reason":null,"source":{"conversation":"<id>","step":3,"generation":0,"database":"<path>","label":"Gemini 4 Argon (High)"}}
{"verified":true,"agent":"agy/gemini-3.8-flash-tiered","harness":"agy","model":"gemini-3.8-flash-tiered","effort":null,"effortReason":"not-recorded","reason":null,"source":{"conversation":"<id>","step":3,"generation":0,"database":"<path>","label":null}}
{"verified":false,"agent":"agy","harness":"agy","model":null,"effort":null,"effortReason":null,"reason":"no-conversation","source":{}}
```

`verified` means the model was read and bound to the call. An unverified answer has the bare harness as `agent`, null `model`, `effort` and `effortReason`, and a `reason`. A verified answer without recorded effort has `effortReason: "not-recorded"`; otherwise `effortReason` is null. `source` holds the harness's locators as far as resolution reached. Pretty mode emits `relay: model unverified (<reason>): <detail>` or, for a verified model without effort, `relay: effort not recorded: <detail>` on stderr. JSON mode includes the gap in the answer without a relay stderr line.

Verified and unverified answers exit `0`; failures exit `1` with kind `model_failed`; usage errors exit `2`. OpenCode and pi model resolution are not supported. A caller that needs a model stamp treats exit `1` or a timeout beyond 2 s like an unverified answer.

### Codex

`relay model --harness codex` (`src/adapters/codex-model.js`, `src/adapters/codex-rollout.js`) reports which model a process running inside a Codex tool call is executing. It reads `CODEX_THREAD_ID` and looks for `sessions/YYYY/MM/DD/rollout-*-<thread>.jsonl` under `$CODEX_HOME`, using `$HOME/.codex` when `CODEX_HOME` is empty or unset. If the thread's day directory yields no match, Relay scans the store's session day directories and `archived_sessions`. It verifies the opening `session_meta` line, binds the call through the caller's nearest `codex` ancestor (below), and reads the last `turn_context` within the final 64 MiB.

The stamp includes `@<effort>` when `turn_context.payload.effort` is a nonempty string. A verified answer without recorded effort has `effort: null` and `effortReason: "not-recorded"`. Unverified answers have `model: null` and `effort: null`. The `source` object includes the thread and rollout path as far as resolution reached.

```json
{"verified":true,"agent":"codex/gpt-6.1-sol@high","harness":"codex","model":"gpt-6.1-sol","effort":"high","effortReason":null,"reason":null,"source":{"thread":"<id>","nearest":"codex","rollout":"<path>"}}
```

`source.nearest` names the caller's nearest harness ancestor as relay's process classifier names it: one of `codex`, `claude-code`, `agy`, `opencode` or `pi`, or `null` when there is none. Every answer that reached the ancestry check carries it, verified or not; `no-thread` answers do not. The set is closed: adding a classifier name is a change to this contract. A caller such as `tasks` uses it to tell another harness started from a Codex shell (`not-under-codex` with that harness) from a process outside every harness (`not-under-codex` with `null`).

**Call binding.** A verified answer needs a binding process that started no later than the original tool call the caller descends from; a later-born descendant alone never establishes a model. Inside Codex's sandbox (Linux; observed at Codex 0.169.0, qualified again at 0.171.0) every tool call runs under its own `codex-linux-sandbox` helper: a `codex` process that is its pid namespace's init (pid 1, parent 0 as the caller sees it) and starts just before the command. That helper adopts the namespace's orphans, so the process directly below it may have been born after the call. The binding process is therefore:

- the helper itself, when the nearest `codex` ancestor is pid 1 with parent 0 and its `argv[0]` basename is `codex-linux-sandbox`;
- otherwise the process directly below the nearest `codex` ancestor (the harness process: `codex`, `codex exec`, `codex app-server`, or the TUI's managed app-server daemon, none of which was observed to adopt orphans).

The answer is `unbound-call` when the nearest `codex` ancestor started after the process directly below it (it adopted that process), or when it is a namespace init that is not the sandbox helper or whose arguments cannot be read. A shell kept from an earlier turn keeps its earlier helper, so it resolves `earlier-turn`, as does a child it starts later.

| `reason` | When unverified |
| --- | --- |
| `no-thread` | `CODEX_THREAD_ID` is unset or empty (hooks, and every process outside Codex). |
| `not-under-codex` | The nearest harness ancestor is not `codex`, or there is none (a reparented daemon, `tmux` server, or another harness started from a Codex shell). |
| `no-rollout` | No rollout file matches the thread (an ephemeral session). |
| `ambiguous-rollout` | More than one rollout file matches the thread ID. |
| `no-turn-context` | The rollout file holds no `turn_context` entry. |
| `scan-limit` | No `turn_context` appears within the last 64 MiB of the rollout file. |
| `unbound-call` | No binding process can be established: the nearest `codex` ancestor adopted the process below it, or is a namespace init other than the sandbox helper. `source.nearest` is `codex`. |
| `earlier-turn` | The binding process started before the latest turn's `turn_context` timestamp. |
| `turn-boundary` | The binding process start interval is within 1 s of the `turn_context` timestamp and cannot be ordered deterministically. |
| `unstampable` | The recorded model or effort is outside the stamp grammar. |

Hard failures include `INVALID_INPUT` (thread ID is not a lowercase UUIDv7), `INVALID_CONFIG` (relative `CODEX_HOME`, or no absolute `HOME` for the default store), `IO_ERROR`, `PROCESS_UNREADABLE`, `PROCESS_UNAVAILABLE`, `DEADLINE_EXCEEDED`, and `INVALID_ROLLOUT` (missing opening `session_meta`, corrupt JSON line in the scanned range, or malformed `turn_context`). Filesystem reads can also surface Node error codes.

**Clock requirement:** A caller is verified only while its binding process's start interval less 1 s lies after the latest `turn_context` timestamp. Between the binding process's start and the `relay model` invocation, the wall clock must move by less than 1 s against the boot clock.

### Claude task provenance

`relay hook --harness claude-code` sets the two variables `tasks` stamps from, `TASKS_AGENT` and `TASKS_MODEL` (`src/provenance.js`), before any subscriber runs and independently of registry publication. It sets nothing for any other harness, and never sets, clears or re-exports a session variable (`CLAUDE_CODE_SESSION_ID`, `TASKS_SESSION`, `CODEX_THREAD_ID` and the like).

- **SessionStart** with a usable absolute `CLAUDE_ENV_FILE`: replaces `<scratchpad_dir>/tasks-model` with the event's `model` (a private temporary file renamed over it, mode `0600`), or removes it when the model is missing or outside the stamp grammar; then appends one export stanza to the env file, preserving its contents (a stanza appended to a file whose last line lacks a newline starts on a new line). The stanza reads the state at every shell command: a file whose whole content is one stamp-grammar line gives `TASKS_MODEL=<model>` and `TASKS_AGENT=claude-code/<model>`; an absent file gives `claude-code` and an empty model; an unreadable or invalid file gives the same plus one stderr line, `relay: tasks-model state is unreadable or invalid; model cleared`. File contents are read by `awk` under the C locale and never evaluated; paths are single-quoted. Without a scratchpad the stanza exports `claude-code` and an empty model. Without `CLAUDE_ENV_FILE` nothing persistent is written.
- **PostModelSwitch**: replaces or removes only the scratchpad state from `to_model`; it never appends to the env file. The next shell command reads the new model.
- **Subscriber children** of every Claude event get `TASKS_AGENT`/`TASKS_MODEL` from that event: the model of a SessionStart or PostModelSwitch, otherwise `claude-code` and an empty model, never an inherited stamp.

Effects are advisory and get their own 500 ms of the work deadline, so a hung write cannot hold notices, registry publication or observers. A failed write adds `PROVENANCE_WRITE_FAILED: <event> <state-replace|state-remove|env-append> <errno>` to the hook's stderr and never changes its reply; effects that outlast their 500 ms add `PROVENANCE_WRITE_FAILED: <event> deadline`, and an unexpected internal error adds `PROVENANCE_WRITE_FAILED: <event> unexpected`; either way subscriber children get `claude-code` and an empty model; a relative scratchpad or env-file path adds `PROVENANCE_INVALID_PATH: <event> <scratchpad|env-file>`. Diagnostics carry no path, model or payload text. When a replacement fails and the old state stays readable, shell commands keep the old model until a later startup or switch succeeds.

Limits: the env file is session-wide, so a subagent running a different model sources the parent's stamp; that is not child-model evidence (relay-d519ef owns child-bound provenance). Effort is not stamped (ops-586742).

### agy

`relay model --harness agy` (`src/adapters/agy-model.js`, `src/adapters/agy-conversation.js`) reads `ANTIGRAVITY_CONVERSATION_ID` (a lowercase UUID), `ANTIGRAVITY_SOURCE_METADATA` (JSON whose `tool.conversationId` matches and whose `tool.stepIndex` is an integer ≥ 0), `ANTIGRAVITY_APP_DATA_DIR` (absolute), and optionally `ANTIGRAVITY_TRAJECTORY_ID`. The nearest recognised harness ancestor must be `agy`, including PID 1.

The resolver opens `<app-data>/conversations/<conversationId>.db` read-only with a 250 ms SQLite busy timeout and reads `gen_metadata` newest first. It chooses the first generation whose `last_step_index` is strictly below the command's `stepIndex`, skipping later generations. This **issuing generation** binds the model to the command's step: a background command continues reporting the generation that started it after a later model switch. Each decoded row must have valid protobuf, a decimal `last_step_index`, and its own conversation as `cascade_id`; decoding stops at the issuing generation. A subagent uses its own conversation, even when its `root_cascade_id` names its parent.

The model comes from the issuing generation's field 19; effort comes from its display label (field 21) ending in a single ` (<letters>)` suffix, lowercased. A matching trailing `-<effort>` is removed from the model id (`claude-sonnet-5-5-low` → `agy/claude-sonnet-5-5@low`). Subagents such as `gemini-3.8-flash-tiered` carry no effort label. The newest row's request variant is unused because older generations may no longer carry it. These fields are agy-private layout, observed with agy cli-1.5.2; layout drift can cause refusal or failure.

| `reason` | When unverified |
| --- | --- |
| `no-conversation` | `ANTIGRAVITY_CONVERSATION_ID` is unset or empty (including hooks and processes outside agy). |
| `not-under-agy` | The nearest recognised harness ancestor is not `agy`, or there is none. |
| `no-step` | `ANTIGRAVITY_SOURCE_METADATA` is unset or empty. |
| `no-conversation-record` | The conversation database is missing. |
| `no-generation` | No generation has `last_step_index` below the call's step. |
| `trajectory-mismatch` | A supplied trajectory differs from the issuing generation's trajectory. |
| `no-model` | The issuing generation carries no model. |
| `unstampable` | The recorded model or effort is outside the stamp grammar. |

Hard failures use `INVALID_INPUT` (invalid conversation UUID or source metadata), `INVALID_CONFIG` (missing, empty or relative app-data directory), `IO_ERROR` (database open/query error), `PROCESS_UNREADABLE` (unreadable ancestry), `INVALID_RECORD` (invalid protobuf or row metadata), or `UNSUPPORTED_RUNTIME` (SQLite unavailable).

relay keeps Node `>=22`. Only the agy path dynamically imports `node:sqlite`; Codex and other commands do not require it. Node 22.0–22.12 need SQLite support enabled where available (`--experimental-sqlite` from 22.5); without it, agy reports `UNSUPPORTED_RUNTIME`, naming the running version and the unflagged minimum, 22.13. Node 22 may emit its standard SQLite `ExperimentalWarning` on stderr, including in JSON mode; relay does not suppress runtime diagnostics.

## Hook dispatch

### Verified native facts

| Fact | Claude Code | Codex |
| --- | --- | --- |
| `PreToolUse` deny | `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}` | identical |
| `PreToolUse` context | `hookSpecificOutput.additionalContext` | identical |
| `UserPromptSubmit` block | top-level `{"decision":"block","reason":"…"}`; context via `hookSpecificOutput.additionalContext` | identical |
| `Stop` / `SubagentStop` continuation | top-level `{"decision":"block","reason":"…"}` (`reason` required) | identical; `reason` becomes the continuation prompt |
| Exit `2` + stderr | blocks `PreToolUse`, `UserPromptSubmit`, and `Stop` even alongside JSON; JSON reason wins over stderr | documented for the same events |
| `Notification`, `SessionStart`, `SessionEnd`, `StopFailure` | no decision control | `SessionEnd` advisory; `PermissionRequest` decision object is unexposed |
| Output size | hook strings capped at 10,000 characters | context kept up to 2,500 tokens, estimated as UTF-8 bytes / 4 (10,000 bytes); larger context reaches the model as a preview naming a saved file (observed on 0.172.0) |
| Outer timeout defaults | 600 s; 30 s for `UserPromptSubmit`; `SessionEnd` 1.5 s default, raised to per-hook `timeout` up to 60 s | 600 s; `SessionEnd` 1 s default, 3 s maximum |

### Subscriber configuration

Supply `--subscribers FILE` with an absolute path to a schema-3 file. Relay checks both the caller-owned 0700 parent directory and the caller-owned 0600 regular file. Symlinks, missing files, old schemas and retired selectors fail with `INVALID_CONFIG`. See [migration](api.md#subscriber-commands).

```json
{
  "schema": 3,
  "searchPath": ["/home/user/.local/bin", "/usr/local/bin", "/usr/bin", "/bin"],
  "subscribers": [
    { "name": "ops-guard", "role": "guard", "kinds": ["before-tool"],
      "harnesses": ["claude-code", "codex"], "tools": ["Bash"],
      "argv": ["relay-guard"], "timeoutMs": 4000 },
    { "name": "familiar", "role": "observer", "registry": "snapshot", "harnesses": ["claude-code", "codex"],
      "kinds": ["session-start", "prompt", "before-tool", "idle", "needs-input",
                "needs-approval", "turn-end", "turn-error", "child-start", "child-stop", "reconcile"],
      "argv": ["familiar", "observe"], "timeoutMs": 2000 },
    { "name": "test-counter", "role": "observer", "registry": "occurrence", "harnesses": ["claude-code"],
      "kinds": ["after-tool", "tool-error"], "tools": ["Bash"],
      "privateFields": [{ "nativeEvent": "PostToolUse", "fields": ["command", "durationMs"] },
                        { "nativeEvent": "PostToolUseFailure", "fields": ["command", "durationMs"] }],
      "argv": ["test-counter"], "timeoutMs": 1000 }
  ]
}
```

- `searchPath` lists the host's command directories in search order: unique, absolute and already normalized (no trailing slash, `.` or `..`), without `:` or NUL, and nonempty whenever `subscribers` is. Nothing in an entry is expanded (`~`, variables, globs), and there is no per-subscriber list. It is both where relay finds each `argv[0]` and the subscriber's own `PATH` ([api.md](api.md#subscriber-commands)).
- `name` matches `^[a-z0-9][a-z0-9-]{0,63}$` and is unique.
- `role` is `guard`, `notice` or `observer`. Guards and notices must name `harnesses`. Every guard `(harness, kind)` pair must select native events that all have a refusal channel; every notice pair, events that all have a context channel. A static channel is not proof of live delivery on an installed harness version; route qualification is separate.
- `kinds` is a nonempty unique subset of the hook kinds; observers may add `reconcile`.
- `nativeEvents` (optional) is a nonempty unique list of native events those kinds and harnesses select, and narrows matching to them.
- `tools` is allowed only when every kind is a tool kind (`before-tool`, `after-tool`, `tool-error`).
- Observers must declare `registry`: `snapshot` for one that reads `$STATE/agents.json` (it runs only after a successful publication or authoritative read, and alone may select `reconcile`), `occurrence` for one that counts events (it runs whatever happened to the registry). The field is rejected on other roles ([registry.md](registry.md#publication-order-and-snapshot-consumption)).
- `privateFields` (optional on guards and observers; rejected on notices) lists `{ nativeEvent, fields }` entries: each native event at most once and one this subscriber selects, each field an exact private key applicable to that event on at least one harness the subscriber selects. There is no wildcard. An observer omitting `privateFields` or declaring `[]` receives `private: {}`. A guard omitting `privateFields` receives every applicable private field (and retains the `before-tool` whole-`toolInput` validity gate); a guard declaring `privateFields: []` receives `private: {}` on every matched event, and a guard declaring entries receives a closed allowlist across its matched events (`private: {}` for unlisted matched events, omitting keys applicable only to other harnesses on multi-harness guards).
- `argv[0]` is a command basename (no `/`, not `.` or `..`) found through `searchPath` ([api.md](api.md#subscriber-commands)); later arguments are passed literally, without a shell. `timeoutMs` is an integer in `1..60000`. There is no detach option.

`purpose: "addressed-delivery"` identifies an optional presenter guard. The
question presenter is one Claude Code Stop guard. It selects exactly
`harnesses: ["claude-code"]`, `kinds: ["turn-end"]` and
`nativeEvents: ["Stop"]`, with `role: "guard"` and
`argv: ["relay", "addressed", "stop"]`. Notice presenters follow the
[addressed notice routes](#addressed-notice-routes). Place it after every matching mandatory
guard. A separate mixed-delivery candidate appends `"--include-broadcasts"`
to that argv. It uses the same optional guard behavior and requires its own
qualification for the pinned configuration. The search-path and executable
rules apply to both invocations.

### Addressed notice routes

Addressed notices ([questions.md](questions.md#addressed-notices)) reach a
session only through the rows of one route table (`src/delivery/routes.js`).
Subscriber validation, dispatch gating, the route names recorded in notice
slots and sender status all read it. Every row is a guard with
`purpose: "addressed-delivery"` for interactive sessions:

| Harness | Native event | Boundary | `argv` | Reply | Status |
| --- | --- | --- | --- | --- | --- |
| Claude Code | `Stop` | turn-end | `relay addressed stop --include-notices` (may add `--include-broadcasts`) | Stop continuation reason | `route unconfirmed` |
| Claude Code | `PreToolUse` | mid-turn | `relay addressed context` | additional context | `route unconfirmed` |
| Codex | `PreToolUse` | mid-turn | `relay addressed context` | additional context | `route unconfirmed` |

A presenter selects exactly one harness, one native event and the kind that
event carries, with no `tools` filter. A mid-turn presenter also declares
`privateFields: []`. Each harness boundary takes at most one presenter, and
the Stop presenter must be the last matching Stop guard. The pointer carries
only notice IDs and encoded sender identities. It tells the session to read
each notice with `relay addressed get ID`, treat it as an agent message, and
acknowledge it with `relay addressed receive ID`.

Presenters run after every mandatory guard and never change a mandatory
outcome. After a mandatory denial or failure nothing is presented and no
slot is spent. Presenter context goes in a separate lowest-priority list. If
it would push the combined context past `CONTEXT_LIMIT`, it is dropped whole
with `ADDRESSED_CONTEXT_DROPPED: <name> <event>`. A presenter that does not
fit the remaining budget records
`ADDRESSED_DELIVERY_FAILED: <name> <event> DEADLINE_EXCEEDED`.

**At Stop** the presenter is a command. It binds its session, makes one
`agent.attempt` call and replies with the continuation reason. When it cannot
confirm the service or its binding it allows with
`ADDRESSED_LOOKUP_FAILED: <code>` on stderr, which dispatch records as
`ADDRESSED_DELIVERY_FAILED: <name> <event> <code>`.

**Mid-turn** dispatch presents the notice itself, because the tool call waits
for it and a second relay process would use most of the latency bound. The
subscriber entry selects the route by its `argv`, and dispatch starts no
command for it. Dispatch asks the service (`agent.pending`) whether this exact
binding has a notice whose push slot is open. The lookup may take at most
100 ms, the warm serial p95 bound over the baseline in
[Route qualification](#route-qualification). An empty, unavailable or slower
answer reserves nothing and records
`ADDRESSED_DELIVERY_SKIPPED: <event> <empty|unavailable|deadline>`, and the
notice keeps its slots for the next tool call or the turn end. After a
positive answer dispatch makes one `agent.attempt` call on the same
connection. The service confirms the session and process against the registry
before it reserves a slot. The lookup and the reservation together have the
subscriber's `timeoutMs`. A reservation that is refused, malformed, late or
cut off records `ADDRESSED_DELIVERY_FAILED: <name> <event> <code>`, with
`UNCONFIRMED`, `INVALID_REPLY`, `DEADLINE` or `UNAVAILABLE` as its code. The
code is `NOT_RESERVED` when the service reserves nothing after a positive
lookup: it could not confirm the recipient's or sender's binding, or the notice
was settled or shown elsewhere in between. A
mid-turn presentation can only add context: it never refuses a tool call or
changes its input.

A `PreToolUse` pointer reaches the model only after that tool call has run,
one call later than a post-tool binding would show it. A session that makes
no further tool call sees the pointer at Stop.

A subagent's tool call never presents a notice, and dispatch makes no lookup
for it. A Claude Code subagent's hook carries the root session's ID beside its
own `childId`, so its context would reach the subagent and spend the root's
slot. A Codex worker has its own agent ID and names its `root`, and a worker
is never a notice recipient. The root agent gets the pointer at its own next
tool call or Stop.

No row is qualified, so status reports at most `route unconfirmed`. Codex
recipients also report `blocked wait unsupported; turn-end unsupported`, and
other harnesses report `unsupported`. The remaining gaps and their owners:

| Gap | Owner |
| --- | --- |
| Qualification records for the three rows | relay-6ec765 |
| Installation identity, so status can report `waiting for boundary` | relay-2ff752 |
| Post-tool binding (`PostToolUse` or `PostToolBatch`) once its transport meets the latency bound | relay-b24284 |
| Codex turn-end fallback | relay-d79534 |
| Serve-initiated busy routes for sessions blocked in a tool call or native wait (the blocked-wait incident, not solved here) | relay-a8d664 |
| pi extension route | relay-c7067b |
| agy Stop and `PreInvocation` presenters | relay-c22dc9 |
| Live store backup, admission flip and subscriber install | hq-4a5665 |

### Budget

`relay hook --harness NAME [--outer-ms H] --subscribers FILE EVENT` derives one budget profile from effective `H` (clamped at 60 s, rejecting `H < 500`, `H > 3000` on Codex `SessionEnd`, and `H > 60000` on Claude Code `SessionEnd`):

| Component | Rule | `H=1000` | `H=1500` | `H=30000` | `H>=60000` |
| --- | --- | --- | --- | --- | --- |
| `margin` | `clamp(H/10, 100, 5000)` | 100 | 150 | 3000 | 5000 |
| `reserve` (termination + reply) | `clamp(H/10, 100, 1000)` | 100 | 150 | 1000 | 1000 |
| `input` | `min(5000, H/5)` | 200 | 300 | 5000 | 5000 |
| `registry` | `min(12000, H/3)` | 333 | 500 | 10000 | 12000 |
| `total` (relay deadline) | `H - margin` | 900 | 1350 | 27000 | 55000 |
| `subscribers` (sum of matching timeouts) | `total - input - registry - reserve` | 267 | 400 | 11000 | 37000 |

A dispatch admitting any subscriber needs `250` (supervisor startup) `+ Σ (timeoutMs + 500)` (each subscriber's cleanup reserve) to fit `subscribers`, ignoring tool filters; a dispatch admitting none reserves nothing. At run time an observer starts only with its timeout and cleanup reserve still left, plus startup if it would be the first subscriber; otherwise it is `SUBSCRIBER_SKIPPED`, never deferred. Consequences at native caps: Claude Code `SessionEnd` at its 1.5 s default admits no subscriber, Codex `SessionEnd` at its 3 s maximum admits one observer of up to 50 ms, and pi at its fixed 5 s lifetime one of up to 584 ms; their registry-only bindings still publish.

The installer includes addressed delivery in its normal composition budget.
At dispatch, optional delivery uses remaining budget only. It reserves the
registry slice, possible supervisor startup, subscriber cleanup and 100 ms
inside the subscriber allowance to write its reply. The lookup uses one
host-monotonic deadline for connect, registry lookup, service attempt and
socket close. Delayed writes can leave a durable attempt with display
unconfirmed.

### Notice protocol

A notice runs only after every guard allowed, before registry publication, and in configuration order: a notice that reads `$STATE/agents.json` sees this event's pre-publication state, and slow notices delay publication. It receives the same `SubscriberEnvelope` as a guard and writes exactly `{}` or `{"context":"<nonempty text>"}`; it cannot deny. Malformed output, a nonzero exit, a timeout, output overflow or a containment failure contributes nothing and is a `NOTICE_FAILED: <name> <event> <code> after <ms> ms` diagnostic; the reply fails open with the remaining context. Guard context, then notice context, joins with newlines under the 10,000-character ceiling (JavaScript string length): guard overflow is a guard failure, and a notice that no longer fits is dropped whole (`NOTICE_DROPPED`), never clipped, so configuration order decides which notices fit. agy's own injection limit is unmeasured and its route unqualified. Context is returned with exit `0` even when publication failed, because harnesses read a reply's context only on exit `0`.

### Guard protocol

Each matching guard receives a `SubscriberEnvelope` on stdin with `registry: {"status":"not-requested"}` (guards run before publication) and either every applicable private field (when `privateFields` is omitted) or only its declared keys for `event.nativeEvent` (`{}` when `privateFields` is `[]` or the event is unlisted, omitting keys applicable only to other harnesses on multi-harness guards). Before projecting and spawning each guard, relay checks its required fields: a `before-tool` guard omitting `privateFields` fails closed with `INVALID_INPUT` when `toolInput.status !== 'valid'`; a `before-tool` or Claude Code/Codex `prompt` guard declaring `privateFields` fails closed with `INVALID_INPUT` when any declared key present on `event.private` has `status === 'invalid'` (delivering `missing` keys as `{ status: 'missing' }`); `Stop` and `SubagentStop` guards are never short-circuited on `invalid` Facts so policy exemptions execute first. A failing preflight records `INVALID_INPUT` naming the guard and invalid key(s) only (never payload values) without spawning it; remaining matching guards still run in configuration order, an explicit `deny` wins with the `INVALID_INPUT` diagnostic preserved on stderr, and if all matching guards fail preflight no supervisor child starts (any early-launched supervisor is released unused). Each spawned guard writes one JSON object `{"decision":"allow"|"deny","reason"?,"context"?}` on stdout with exit code `0`. `deny` requires `reason`. Present `reason` and `context` strings and combined `allow` context across guards are each capped at `CONTEXT_LIMIT` (`10000` characters); oversize output is `INVALID_REPLY` (a refusal on refusal-capable events). All matching guards run in configuration order even after a denial; the first denial's `reason` wins and drops any `context`. Any guard error or timeout produces a refusal with reason `relay refused: <CODE>: <message>`, with additional mandatory guard failures preserved in stderr diagnostics.

The addressed Stop binding alone receives top-level `sessionHandle: Handle |
null` and `deliveryDeadline` in its schema-2 event envelope. The handle comes
from the same session resolution used for supervision. The deadline is a
host-monotonic timestamp in integer milliseconds. Other subscribers keep
their existing envelope. The guard considers a completed Claude Code Stop
with validated `stop_hook_active: false` and matching registry identity.
An interrupted turn supplies no completed Stop. The native continuation
reason lists only request IDs and encoded sender identities. A recipient reads
and acknowledges a question separately, as described in the [addressed socket protocol](questions.md#addressed-socket-operations).

### Observer and reconciliation protocol

Each matching observer receives a `SubscriberEnvelope` on stdin (stdout is discarded), with only the private fields it selected:

```json
{"schema":2,"type":"event","subscriber":"<name>","event":{"schema":2,"kind":"before-tool","harness":"claude-code","nativeEvent":"PreToolUse","cwd":"/repo","identity":{"status":"valid","value":{"agentId":"claude-code:s","sessionId":"s"}},"facts":{},"tool":{"name":{"status":"valid","value":"Bash"},"id":{"status":"missing"}},"private":{}},"registry":{"status":"ready","generation":"<uuid>","revision":4}}
```

`registry` is `ready` with the published generation and revision, `unavailable` with a code (`NO_SNAPSHOT` when no snapshot exists), or `not-requested` for an event with no registry effect. Reconciliation sends a `ReconcileEnvelope`. Snapshot observers run after a successful registry publication, authoritative read or reap; after a registry failure they are skipped with a diagnostic and healed by reconciliation. Occurrence observers run after the publication attempt either way, with the registry position or the failure code. Background counts from Claude Code `Stop` reach observers through the published row (`Agent.background`), or as the selected `backgroundTasks` field.

`reaped` lists only rows pruned for dead processes. Rows an event removes (a `SessionEnd`'s root and workers, a Codex root `SessionStart`'s retired rows, a Codex worker `SubagentStop` removal when its root row is absent, an `agy` root event's retired same-process peers, or an `agy` subagent `Stop` removal alongside a live peer) and rows dropped by schema-1 supersession appear only as their absence from the snapshot. The envelope carries no snapshot; observers read `$STATE/agents.json` at or after `registry.revision`.

## Route qualification

A dispatch binding is installed only on proof that its route works on the installation. Static encoder support (a decoder and a reply encoding in this package) is not that proof, and neither is the schema-1 capability and ask-route `--evidence` record, which keeps its own domain. The proof is a schema-2 **HookQualification** record, read by `relay install --qualification FILE`, validated by `parseQualification` and merged with the host contract store (exported as `relay/qualification` and `relay/qualification/store`; signatures in [api.md](api.md#route-qualification-exports)). It holds two kinds of evidence, because they change for different reasons:

- **Build results** say what relay costs on a host: failure handling, cleanup, transport latency and policy equivalence. They change with relay, the subscriber composition and the platform, so they are keyed by relay commit, composition digest and platform, never by harness version. The latency runner measures them once per relay release or composition change, on one host per platform; a second host is measured only when it runs another platform.
- **Contract blocks** say what a harness version does with relay's hooks: which entries it selects for each matcher case, the payloads it sends, how it treats each reply kind, the Stop retry flag, and its behaviour on an outer timeout or a killed hook. They change with the harness version, so they are keyed by harness version, session mode and platform, and each cell records one observation with its time. The contract probe (`scripts/hook-qualification/contract.mjs` in the repository) records them for each newly installed harness version, unattended, in the host contract store of the platform's probing host, which promotes them into a shared observations file every other host reads. Results that ship with a relay release are committed in the record.

```ts
type BuildCheck = { status: 'passed' | 'unknown' | 'unavailable' | 'unsupported' | 'not-applicable';
  evidence: string[]; owner?: string };            // owner: an open task id, e.g. relay-91ecda
type ContractCheck = { status: 'passed' | 'drift' | 'unknown' | 'not-applicable';
  at: string;                                      // when it was observed: YYYY-MM-DD or a UTC time ending in Z
  evidence: string[]; owner?: string };
type Role = 'guard' | 'notice' | 'observer' | 'registry'; // registry: a writer no subscriber matches
type HookQualification = {
  schema: 2; harness: 'claude-code' | 'codex' | 'agy'; note?: string;
  build: {
    relayCommit: string;                           // the full 40-hex commit measured
    configDigest: string | null;                   // sha256 of the subscriber file measured; null matches no installation
    platform: string; note?: string;
    routes: { event: string; role: Role;           // event: a binding name: SessionStart, Notification:idle_prompt, ...
      outerMs: number;                             // the outer budget measured at
      cases: string[];                             // the matcher cases the latency workload covered
      failure: BuildCheck; cleanup: BuildCheck; latency: BuildCheck; policyEquivalence: BuildCheck }[];
  }[];
  contract: {
    version: string; sessionMode: string; platform: string;
    relayCommit: string;                           // the full 40-hex commit the probe ran
    note?: string;
    routes: { event: string; role: Role;
      cases: string[];                             // the matcher cases selection observed
      contextLimit: number | null;                 // the native context limit delivery observed
      selection: ContractCheck; decode: ContractCheck; nativeReply: ContractCheck;
      liveDelivery: ContractCheck; retryFlag: ContractCheck; outerFailure: ContractCheck }[];
  }[];
};
```

A contract cell's status is `passed` (observed to hold), `drift` (observed to fail), `unknown` (the run could not establish it) or `not-applicable` (the mode cannot show it, such as a Notification case in print mode). A stored cell is always an observation: `carried` is never written, and a cell with a `carried` status, `provenance` or `from` is refused. Validation is strict: no other fields; harness versions are dotted decimal numbers, ordered segment by segment (`compareVersions`); build routes are unique by `(event, role, outerMs)` within an entry, contract routes by `(event, role)` within a block, and blocks by `(version, sessionMode, platform)`; outer budgets are whole seconds in milliseconds; cases are unique tokens; a passed latency names the cases it covered and a passed selection the cases it observed. Evidence names the tested revision, route, version and mode, and its source; latency evidence names each host it was measured on as `host=NAME`. Which checks a route needs follows these rules (`applicableChecks`): `retryFlag` only on Claude Code and Codex `Stop`, and `SubagentStop` where it can refuse, where it is required for every role, because relay's own infrastructure failure refuses there on a first attempt whatever subscribers run; `cleanup` and `policyEquivalence` everywhere except a `registry` route, which starts no subscriber and carries no policy; `latency` everywhere except in a build entry whose `configDigest` is null, which names no composition to time and matches no installation, so no later run could fill the cell (earlier evidence lines may stay beside the `not-applicable`). In such an entry a needed `policyEquivalence` may also be `not-applicable`, since there is no composition to replay, or keep a result. A check a route does not need is `not-applicable`. Apart from that, a needed build check is never `not-applicable`, and any status other than `passed` carries an owner and a reason. A needed contract check may be observed `not-applicable` where the session mode cannot show it. A schema-1 record is refused with its migration: move failure, cleanup, latency and policy equivalence into build entries and the version- and mode-keyed checks into contract blocks whose cells each record when they were observed.

**Probing host and shared observations.** Contract facts belong to the harness version, mode and platform, not to the host that observed them, so one host per platform probes: the platform's probing host, chosen by the operator. It promotes its store's observations into a **shared observations file**, one per harness, kept by the consumer beside the committed record (for hq, `local/harnesses/qualification/<harness>.observations.json`) and reaching every host that shares it. The file holds the store's own entries, `{attempt, at, block}`, each block whole as the probe wrote it; nothing is merged into the record, so replacing the record with a new release's copy never touches promoted observations. Its one writer is declared by the operator in `probing-hosts.json` beside it, mapping each harness and platform to one host's node name; promotion reads the declaration first and refuses before reading or writing the observations file unless the declaration names this host, whether or not the file exists, so no host can appoint itself, and it never creates or edits the declaration. A declaration naming two hosts for one harness is invalid, since one file serves each harness. Every other host runs no probe, no timer and no relay checkout dependencies: it is admitted at a harness version once the probing host has observed that version and the file has synced. A manual probe on such a host stays in its own store.

**Merge.** Install merges the committed record, the shared observations file (`--observations FILE`) and every observation in the host contract store (`mergeQualification`), in that order. The store keeps every observation, appended and never overwritten, and the shared file is append-only by attempt id. For each version, mode, platform, route and check, the merged cell is the most recent conclusive observation (`passed`, `drift` or `not-applicable`) by its `at`, from any source, and `unknown` only when no observation is conclusive; a tie goes to the later source (the store last), then to the later entry. Drift is promoted like a pass, so every host refuses new installs of a drifted route at that version and later ones. An inconclusive rerun therefore never replaces a conclusive observation, and a fix followed by a passing rerun replaces a drift.

**Admission.** An installation qualifies a route (`qualifyBinding`) when all of these hold:

1. **Build.** A build entry names the installation's relay commit, subscriber digest and platform. A refusal says which of the three no entry matches.
2. **Contract.** Each needed contract check is resolved by walking the merged cells of the same harness, session mode and platform from the installed version down through earlier versions. `passed` or `not-applicable` at the installed version admits it as **observed**. `drift` refuses, naming the check, the version it was observed at and that observation's evidence. `unknown`, or no cell, continues to the next earlier version. `passed` or `not-applicable` at an earlier version admits it as **carried** from that version. Reaching no conclusive cell refuses it as unknown, naming the owner and evidence of the nearest unknown observation. A later version never carries downward, and a drift reached first refuses every later version as well.
3. **Fail-closed Stop.** Every route on an event with the retry escape (Claude Code and Codex `Stop`, `SubagentStop` where it can refuse), whatever its role, needs `retryFlag` passed and observed at the installed version and mode: relay's own failure, such as a configuration that does not load, refuses that event whatever subscribers run on it. A carried, `unknown`, `drift` or `not-applicable` retry cell refuses the route and names the pending probe. A fail-closed Stop that refuses on infrastructure failure, on a version that no longer sends the retry flag, can keep a session from ending; every other route admits on carried cells.
4. **Latency.** A build route of the same event and role, measured at an outer budget no larger than the binding's, has every needed build check `passed`. Its latency evidence has at least one `host=NAME` line, and each such line names the budget it was measured at (`outerMs=N`, at most the binding's: an admitted composition's transport cost does not grow with its outer deadline). Its `cases` include every matcher case of the binding at this version and mode, which are the cases of the resolved `selection` observation, observed or carried. A result for one event never fills a sibling event's route, and a case the workload did not cover leaves the route unqualified (Claude Code `PreToolUse`'s `AskUserQuestion` case today).
5. **Context limit.** A guard or notice on an event with a native context channel takes its limit from the resolved `liveDelivery` observation's `contextLimit`, which must be present and at least relay's own 10,000-character limit (relay enforces no smaller one).

`qualifyInstall` requires every route the selected bindings install to qualify: one per role among the subscribers matching the binding, or one `registry` route when none match (`requiredRoutes`). `qualifyRoutes` does the same for routes a caller names itself. Both return one warning per route admitted on a carried check, naming each carried check's source version and date; `relay install` prints them on stderr. A failure is `UNQUALIFIED_ROUTE`, naming the route and the first missing proof with its owner; `routeGaps` lists every missing proof of a route by the same rules, for planning ([api.md](api.md#route-qualification-exports)), and admits nothing. A route that qualifies installs independently of every other: `--event SessionStart` installs SessionStart while Stop stays native and unqualified.

**Drift and carried exposure.** A refusal governs only new installs: a route already wired on the host keeps running, because relay never rewires live host hooks on its own. The contract probe raises a drift alarm naming the route, its role, the failed check, the harness version and each settings file that wires the route, among the settings files declared to the probe and the recorded cutover targets, with that file's recorded cutover and its rollback command; acting on it is the operator's decision. The alarm clears when the installed version has the check observed, or when it has named a settings file and none of those files wires the route any more. An alarm for a version the probing host no longer runs also clears once the installed version's probe records the same check passed or not-applicable, or drift while that version's own drift alarm for the route is active. Otherwise an alarm naming a settings file outside the probing host's home (a shared, rendered file other hosts read) clears only on that scan, never on the probing host's installed version, because that version says nothing about the other hosts'. Alarms stay on the probing host; a failed promotion raises its own alarm, active until a promotion succeeds. When the probe cannot run for a new version, the carried cells stay in place with no time limit, install keeps admitting on them with its warning, and the probe keeps a cannot-run alarm active until someone acts (shown when raised, then in a daily summary notice). During that time a harness change that breaks a fail-open guard, a notice or an observer goes unenforced or unseen; the warnings and alarms make that exposure visible. On a host that does not probe, exposure after a release lasts until the probing host's observation of that version reaches it, even when both update together: detection (the probing host's hourly pass, so up to about an hour after it installs the version), the probe (up to 20 minutes per mode), promotion, and the file sync, which has no bound when sync stalls; installing a version there first adds the time until the probing host installs it. Until the file arrives, a new install of a fail-closed Stop route there waits for its exact-version `retryFlag` pass, every other eligible route is admitted on carried cells with the carried warning, and a drift the probing host has already observed is not yet enforced there. No alarm is raised on that host during the window.

Each cutover pins a binary/config pair: every relay dispatch entry names its node, `relay.js` and subscriber file. A cutover installs the new relay at a new versioned path with its own versioned subscriber file, so the prior pair stays runnable beside it; `install` refuses (`PAIR_NOT_RETAINED`) to give a prior relay's subscriber file to a different relay. `relay pairs` lists the pairs a settings file pins with their digests, so a pair recorded before cutover can be compared after recovery. The cutover artifact keeps the schema-1 artifact format, so the prior relay's own `relay rollback --artifact FILE` restores the exact prior settings; `install --apply` records each changed target, the artifact and that recovery command in the host contract store. agy settings are generated outside relay; that generator validates its records with `relay/qualification` against the contract in `relay/fixtures/hook-qualification.json`.

**agy.** agy Stop has no retry escape: on relay's own failure, or a guard that is missing or times out, relay replies with empty stdout and exit `0`, never a `continue` reply (fail open), so no turn is held on infrastructure failure and there is no first-attempt refusal for a retry flag to release. `retryFlag` is therefore `not-applicable` on every agy route, and the fail-closed Stop rule of admission above does not apply to agy. The Stop guard's `liveDelivery` and `nativeReply` come instead from the contract probe's `stop-retry` run, which requires each denial's reason to reach the immediately following model request of the same conversation and Stop to fire again at `executionNum` 1 and be allowed. The contract probe runs agy only on request, in interactive mode, against a binary pinned by its sha256; no timer or promotion covers it. An agy block holds SessionStart (notice, observer) and Stop (guard, observer); its selection has the one case `all`. The latency runner's failure conditions on agy Stop replace the one guard, wherever it sits, and expect relay's fail-open reply; a `continue` reply fails the sample.

A build route's `latency` check passes only on transport latency evidence from one host per platform the rollout names, each on Node 22 and a development runtime, against that host's own deployed composition for an event the deployment already relays or its native-only path for a newly transported one, meeting every bound of the frozen table: warm serial (p95 +100, p99 +150, max +250 ms over the baseline; absolute max 1000 ms), fresh-process cold (p99 +200, max +300 ms; absolute 1500 ms), missing first command (the role's own failure, no fallback, max 1000 ms), timeout with a grandchild (within the subscriber timeout +750 ms, nothing surviving), concurrent batches of four (p99 +250, max +500 ms; absolute 2000 ms; no lost occurrence) and the supervisor alone (combined p99 150 ms, max 250 ms). The outer budget is 20 s or the harness's native cap, whichever is smaller, except Claude Code SessionStart, whose six-subscriber composition does not admit at 20 s and is measured at 30 s on both paths. The comparison is equal-work: each invocation the baseline runs is paired with exactly one candidate invocation running the same fixture work. Two exceptions exist. The first is an addressed guard, which has no deployed counterpart and which a relayed manifest may declare as `candidateOnly` work, its cost charged to the candidate against the same bounds. For the Claude Code Stop guard, a synthetic stand-in must run exactly once in every timed candidate sample and never in the baseline. The Claude Code or Codex PreToolUse guard is run by dispatch itself, with no process, so each warm and cold candidate reply must instead carry the one notice a real service holds for it, and each concurrent batch must present its one shared notice exactly once. The second is new notice policy, such as notices a cutover adds to an event that never ran them natively. A manifest may declare it as `candidateNotices`, naming `notice` subscribers of the candidate config that no deployed configuration runs; each stand-in must run exactly once in every timed candidate sample and never in the baseline, with its cost charged to the candidate in the same way. One result over a bound is recorded as passed, on the user's ruling of 2026-12-23: Claude Code SessionStart `clear` at relay v0.16.0, for the composition measured then. It ran no relay line before, so its native-only baseline charges it the whole relay path (warm p95 +175 ms against +100, p99 +183 ms against +150); every other bound was met. The bounds and the judge are unchanged, and another result that misses one needs its own ruling. The evidence is synthetic, so a migrated policy's own cost is replayed by its owner before that policy's cutover. The measurement launches no harness: each host's installed harness version and the manifest's session mode are recorded as context and are not part of the key, so a passed result supports its route at any harness version and in any session mode. Payload size and list lengths are benchmark parameters: a pass qualifies the binding's transport cost as timed, and install enforces no payload limit. Latency is remeasured only when the relay commit, the composition digest, the platform or the benchmark changes; the benchmark is widened when a contract probe shows a decoded field or entry shape that the timed input lacks.

Addressed delivery stays keyed as a guard route. Adding its purpose and
ordering changes the configuration digest, so a donor-2 result is ineligible
for the new composition. Qualification for this candidate requires independent
evidence of the first eligible Stop, the actual reason seen in the recipient
harness, and explicit receipt and attributed answer at that binding.

### Route status

The committed evidence is one schema-2 record per harness in the repository at `docs/evidence/hook-transport/route-status.json`; the tables below are generated from it (`node scripts/hook-qualification/route-status.mjs write`), and each record's notes and evidence lines say what was run where. Qualified for their recorded compositions: Claude Code SessionStart and Stop at 2.1.331, interactive and print (hq's donor-2 composition at relay v0.5.0 `1f1c28da`), and UserPromptSubmit, both Notifications, StopFailure and SessionEnd at 2.1.335 interactive (the deployed v0.5.0 subscriber config `8b6b51ee`). At relay v0.16.0 (`9d3afaf8`) the build checks also passed for the personal composition hq installed on 2026-12-23 (`e8ad7e10`): SessionStart for `startup`, `resume` and, by the user's ruling on its measured delay, `clear`, and Stop. Latency was measured on one host against the v0.5.0 deployment it replaced, no longer live; install also needs contract observations, and none committed here shows `clear`. Its familiar observers on other events, and hq's work composition, have no build rows. PreToolUse at 2.1.335 is refused because its latency covers only the `other` case, not `AskUserQuestion`. Codex latency passed for the seven routes with subscriber work in that same v0.5.0 config (SessionStart, UserPromptSubmit, PreToolUse, PermissionRequest, Stop, SubagentStart, SubagentStop), but those routes stay refused at v0.5.0 because its cleanup on a Codex hook timeout is unsupported (the containment fix shipped in v0.12.0); Codex SessionEnd in that config has no subscriber, so its row is relay's registry writer at the 3 s binding; its latency is not measured at v0.5.0, since the other routes' cleanup already keeps that composition from qualifying. At relay v0.13.0 (`166347d9`) failure, cleanup, latency and policy equivalence passed for the same seven routes (eight route rows, with SessionStart carrying both notice and observer) in both compositions the Codex cutover installed, personal (`334812c5`) and work (`8f762e62`); latency was measured on one host against the v0.5.0 composition those replaced, a historical baseline that was no longer live. Both compositions leave SessionEnd to Codex's native hooks, so they need no registry row. At 2.1.335 in print mode the Notification cases cannot arise, and the delivery, reply and outer-failure cells stay `unknown` until print probes run. Qualification is not activation, which needs its own grant. Rows from the schema-1 matrix for Claude Code 2.1.325 and 2.1.323 and Codex, and the Codex post-fix probe entry, name no composition, so their build entries match no installation and record latency `not-applicable`; their contract cells still count as earlier observations for later versions. The tables show only committed evidence: the contract probe's observations of later harness versions stay in the probing host's contract store and its shared observations file, and install merges them over the record. In the tables, `n/a` is not-applicable and a parenthesized task owns an open or drifted cell.

agy has contract rows for interactive mode, observed at 1.6.2, and for print mode, observed at 1.6.3, both on one Linux host against a scripted loopback provider. A resumed print turn is a new process and fired no second SessionStart. At relay v0.16.0 (`9d3afaf8`) failure, cleanup and latency passed on one host, at a 20 s outer budget, for the composition that would replace hq's agy bridge (`5979e6a2`: familiar and two notices on SessionStart, familiar and the claim guard on Stop). A first latency run failed SessionStart's cold bounds while a timer job loaded the host, and a second run the user granted passed; the evidence lines name both. That composition does not qualify for install yet: its familiar observer on PreToolUse has neither contract nor build rows.

<!-- route-status:begin (generated by scripts/hook-qualification/route-status.mjs) -->
| Harness | Version, mode | Route | selection | decode | nativeReply | liveDelivery | retryFlag | outerFailure |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code | 2.1.335, interactive (linux, 1f1c28da) | UserPromptSubmit (observer) | passed: all | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.335, interactive (linux, 1f1c28da) | PreToolUse (observer) | passed: AskUserQuestion, other | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.335, interactive (linux, 1f1c28da) | Notification:idle_prompt (observer) | passed: idle_prompt | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.335, interactive (linux, 1f1c28da) | Notification:permission_prompt (observer) | passed: permission_prompt | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.335, interactive (linux, 1f1c28da) | StopFailure (observer) | passed: all | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.335, interactive (linux, 1f1c28da) | SessionEnd (observer) | passed: all | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.335, print (linux, 1f1c28da) | UserPromptSubmit (observer) | passed: all | passed | unknown (relay-81fdf1) | unknown (relay-81fdf1) | n/a | unknown (relay-81fdf1) |
| Claude Code | 2.1.335, print (linux, 1f1c28da) | PreToolUse (observer) | passed: other | unknown (relay-81fdf1) | unknown (relay-81fdf1) | unknown (relay-81fdf1) | n/a | unknown (relay-81fdf1) |
| Claude Code | 2.1.335, print (linux, 1f1c28da) | Notification:idle_prompt (observer) | n/a | n/a | n/a | n/a | n/a | n/a |
| Claude Code | 2.1.335, print (linux, 1f1c28da) | Notification:permission_prompt (observer) | n/a | n/a | n/a | n/a | n/a | n/a |
| Claude Code | 2.1.335, print (linux, 1f1c28da) | StopFailure (observer) | passed: all | passed | unknown (relay-81fdf1) | unknown (relay-81fdf1) | n/a | unknown (relay-81fdf1) |
| Claude Code | 2.1.335, print (linux, 1f1c28da) | SessionEnd (observer) | passed: all | passed | unknown (relay-81fdf1) | unknown (relay-81fdf1) | n/a | unknown (relay-81fdf1) |
| Claude Code | 2.1.331, interactive (linux, 1f1c28da) | SessionStart (notice) | passed: startup, resume | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.331, interactive (linux, 1f1c28da) | SessionStart (observer) | passed: startup, resume | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.331, interactive (linux, 1f1c28da) | Stop (guard) | passed: all | passed | passed | passed | passed | passed |
| Claude Code | 2.1.331, interactive (linux, 1f1c28da) | Stop (observer) | passed: all | passed | passed | passed | passed | passed |
| Claude Code | 2.1.331, print (linux, 1f1c28da) | SessionStart (notice) | passed: startup, resume | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.331, print (linux, 1f1c28da) | SessionStart (observer) | passed: startup, resume | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.331, print (linux, 1f1c28da) | Stop (guard) | passed: all | passed | passed | passed | passed | passed |
| Claude Code | 2.1.331, print (linux, 1f1c28da) | Stop (observer) | passed: all | passed | passed | passed | passed | passed |
| Claude Code | 2.1.325, interactive (linux, aa56101b) | SessionStart (observer) | unknown (relay-81fdf1) | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.325, interactive (linux, aa56101b) | UserPromptSubmit (observer) | unknown (relay-81fdf1) | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.325, interactive (linux, aa56101b) | PreToolUse (observer) | unknown (relay-81fdf1) | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.325, interactive (linux, aa56101b) | Notification:idle_prompt (observer) | unknown (relay-81fdf1) | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.325, interactive (linux, aa56101b) | Notification:permission_prompt (observer) | unknown (relay-81fdf1) | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.325, interactive (linux, aa56101b) | Stop (observer) | unknown (relay-81fdf1) | passed | passed | passed | passed | passed |
| Claude Code | 2.1.325, interactive (linux, aa56101b) | StopFailure (observer) | unknown (relay-81fdf1) | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.325, interactive (linux, aa56101b) | SessionEnd (observer) | unknown (relay-81fdf1) | passed | passed | passed | n/a | passed |
| Claude Code | 2.1.323, interactive (linux, 16cf7dae) | SessionStart (observer) | unknown (relay-81fdf1) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Claude Code | 2.1.323, interactive (linux, 16cf7dae) | UserPromptSubmit (observer) | unknown (relay-81fdf1) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Claude Code | 2.1.323, interactive (linux, 16cf7dae) | PreToolUse (observer) | unknown (relay-81fdf1) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Claude Code | 2.1.323, interactive (linux, 16cf7dae) | Notification:idle_prompt (observer) | unknown (relay-81fdf1) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Claude Code | 2.1.323, interactive (linux, 16cf7dae) | Notification:permission_prompt (observer) | unknown (relay-81fdf1) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Claude Code | 2.1.323, interactive (linux, 16cf7dae) | Stop (observer) | unknown (relay-81fdf1) | passed | passed | unknown (relay-d487c1) | unknown (relay-d487c1) | unknown (relay-d487c1) |
| Claude Code | 2.1.323, interactive (linux, 16cf7dae) | StopFailure (observer) | unknown (relay-81fdf1) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Claude Code | 2.1.323, interactive (linux, 16cf7dae) | SessionEnd (observer) | unknown (relay-81fdf1) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Codex | 0.177.3, print (linux, a45d8e46) | SessionStart (notice) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | SessionStart (observer) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | SubagentStart (observer) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | UserPromptSubmit (guard) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | UserPromptSubmit (notice) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | UserPromptSubmit (observer) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | PreToolUse (guard) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | PreToolUse (observer) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | PermissionRequest (observer) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | Stop (guard) | passed: all | passed | passed | passed | passed | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | Stop (observer) | passed: all | passed | passed | passed | passed | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | SubagentStop (guard) | passed: all | passed | passed | passed | passed | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | SubagentStop (observer) | passed: all | passed | passed | passed | passed | passed |
| Codex | 0.177.3, print (linux, a45d8e46) | SessionEnd (observer) | passed: all | passed | passed | passed | n/a | unknown (relay-45e2e6) |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | SessionStart (notice) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | SessionStart (observer) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | SubagentStart (observer) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | UserPromptSubmit (guard) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | UserPromptSubmit (notice) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | UserPromptSubmit (observer) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | PreToolUse (guard) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | PreToolUse (observer) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | PermissionRequest (observer) | passed: all | passed | passed | passed | n/a | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | Stop (guard) | passed: all | passed | passed | passed | passed | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | Stop (observer) | passed: all | passed | passed | passed | passed | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | SubagentStop (guard) | passed: all | passed | passed | passed | passed | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | SubagentStop (observer) | passed: all | passed | passed | passed | passed | passed |
| Codex | 0.177.1, interactive (linux, 3487fbfb) | SessionEnd (observer) | passed: all | passed | passed | passed | n/a | unknown (relay-45e2e6) |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | SessionStart (notice) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | n/a | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | SessionStart (observer) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | n/a | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | SubagentStart (observer) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | n/a | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | UserPromptSubmit (guard) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | n/a | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | UserPromptSubmit (notice) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | n/a | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | UserPromptSubmit (observer) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | n/a | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | PreToolUse (guard) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | n/a | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | PreToolUse (observer) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | n/a | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | PermissionRequest (observer) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | n/a | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | Stop (guard) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | passed | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | Stop (observer) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | passed | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | SubagentStop (guard) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | passed | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | SubagentStop (observer) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | passed | passed |
| Codex | 0.174.0, interactive (linux, 8fc96c73) | SessionEnd (observer) | unknown (relay-b3dc99) | unknown (relay-b3dc99) | passed | passed | n/a | unknown (relay-45e2e6) |
| Codex | 0.172.0, interactive (linux, b66a180a) | SessionStart (observer) | unknown (relay-b3dc99) | passed | passed | passed | n/a | drift (relay-e200ec) |
| Codex | 0.172.0, interactive (linux, b66a180a) | SubagentStart (observer) | unknown (relay-b3dc99) | passed | passed | passed | n/a | drift (relay-e200ec) |
| Codex | 0.172.0, interactive (linux, b66a180a) | UserPromptSubmit (observer) | unknown (relay-b3dc99) | passed | passed | passed | n/a | drift (relay-e200ec) |
| Codex | 0.172.0, interactive (linux, b66a180a) | PreToolUse (observer) | unknown (relay-b3dc99) | passed | passed | passed | n/a | drift (relay-e200ec) |
| Codex | 0.172.0, interactive (linux, b66a180a) | PermissionRequest (observer) | unknown (relay-b3dc99) | passed | passed | passed | n/a | drift (relay-e200ec) |
| Codex | 0.172.0, interactive (linux, b66a180a) | Stop (observer) | unknown (relay-b3dc99) | passed | passed | passed | passed | drift (relay-e200ec) |
| Codex | 0.172.0, interactive (linux, b66a180a) | SubagentStop (observer) | unknown (relay-b3dc99) | passed | passed | passed | passed | drift (relay-e200ec) |
| Codex | 0.172.0, interactive (linux, b66a180a) | SessionEnd (observer) | unknown (relay-b3dc99) | passed | passed | passed | n/a | unknown (relay-45e2e6) |
| Codex | 0.168.0, interactive (linux, 16cf7dae) | SessionStart (observer) | unknown (relay-b3dc99) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Codex | 0.168.0, interactive (linux, 16cf7dae) | SubagentStart (observer) | unknown (relay-b3dc99) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Codex | 0.168.0, interactive (linux, 16cf7dae) | UserPromptSubmit (observer) | unknown (relay-b3dc99) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Codex | 0.168.0, interactive (linux, 16cf7dae) | PreToolUse (observer) | unknown (relay-b3dc99) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Codex | 0.168.0, interactive (linux, 16cf7dae) | PermissionRequest (observer) | unknown (relay-b3dc99) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| Codex | 0.168.0, interactive (linux, 16cf7dae) | Stop (observer) | unknown (relay-b3dc99) | passed | passed | unknown (relay-d487c1) | unknown (relay-d487c1) | unknown (relay-d487c1) |
| Codex | 0.168.0, interactive (linux, 16cf7dae) | SubagentStop (observer) | unknown (relay-b3dc99) | passed | passed | unknown (relay-d487c1) | unknown (relay-d487c1) | unknown (relay-d487c1) |
| Codex | 0.168.0, interactive (linux, 16cf7dae) | SessionEnd (observer) | unknown (relay-b3dc99) | passed | passed | unknown (relay-d487c1) | n/a | unknown (relay-d487c1) |
| agy | 1.6.2, interactive (linux, c9d1efa3) | SessionStart (notice) | passed: all | passed | passed | passed | n/a | passed |
| agy | 1.6.2, interactive (linux, c9d1efa3) | SessionStart (observer) | passed: all | passed | passed | passed | n/a | passed |
| agy | 1.6.2, interactive (linux, c9d1efa3) | Stop (guard) | passed: all | passed | passed | passed | n/a | passed |
| agy | 1.6.2, interactive (linux, c9d1efa3) | Stop (observer) | passed: all | passed | passed | passed | n/a | passed |
| agy | 1.6.3, print (linux, d149b97c) | SessionStart (notice) | passed: all | passed | passed | passed | n/a | passed |
| agy | 1.6.3, print (linux, d149b97c) | SessionStart (observer) | passed: all | passed | passed | passed | n/a | passed |
| agy | 1.6.3, print (linux, d149b97c) | Stop (guard) | passed: all | passed | passed | passed | n/a | passed |
| agy | 1.6.3, print (linux, d149b97c) | Stop (observer) | passed: all | passed | passed | passed | n/a | passed |

| Harness | Relay commit, config | Route, outer budget | Latency cases | failure | cleanup | latency | policyEquivalence |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code | `9d3afaf8`, `e8ad7e10` (linux) | SessionStart (notice), 600 s | startup, resume, clear | passed | passed | passed | passed |
| Claude Code | `9d3afaf8`, `e8ad7e10` (linux) | SessionStart (observer), 600 s | startup, resume, clear | passed | passed | passed | passed |
| Claude Code | `9d3afaf8`, `e8ad7e10` (linux) | Stop (guard), 600 s | all | passed | passed | passed | passed |
| Claude Code | `9d3afaf8`, `e8ad7e10` (linux) | Stop (observer), 600 s | all | passed | passed | passed | passed |
| Claude Code | `1f1c28da`, `8b6b51ee` (linux) | UserPromptSubmit (observer), 600 s | all | passed | passed | passed | passed |
| Claude Code | `1f1c28da`, `8b6b51ee` (linux) | PreToolUse (observer), 600 s | other | passed | passed | passed | passed |
| Claude Code | `1f1c28da`, `8b6b51ee` (linux) | Notification:idle_prompt (observer), 600 s | idle_prompt | passed | passed | passed | passed |
| Claude Code | `1f1c28da`, `8b6b51ee` (linux) | Notification:permission_prompt (observer), 600 s | permission_prompt | passed | passed | passed | passed |
| Claude Code | `1f1c28da`, `8b6b51ee` (linux) | StopFailure (observer), 600 s | all | passed | passed | passed | passed |
| Claude Code | `1f1c28da`, `8b6b51ee` (linux) | SessionEnd (observer), 60 s | all | passed | passed | passed | passed |
| Claude Code | `1f1c28da`, `19b427ac` (linux) | SessionStart (notice), 600 s | startup, resume | passed | passed | passed | passed |
| Claude Code | `1f1c28da`, `19b427ac` (linux) | SessionStart (observer), 600 s | startup, resume | passed | passed | passed | passed |
| Claude Code | `1f1c28da`, `19b427ac` (linux) | Stop (guard), 600 s | all | passed | passed | passed | passed |
| Claude Code | `1f1c28da`, `19b427ac` (linux) | Stop (observer), 600 s | all | passed | passed | passed | passed |
| Claude Code | `16cf7dae`, no composition (linux) | SessionStart (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | UserPromptSubmit (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | PreToolUse (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | Notification:idle_prompt (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | Notification:permission_prompt (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | Stop (observer), 600 s | none | passed | passed | n/a | unknown (tasks-e67608) |
| Claude Code | `16cf7dae`, no composition (linux) | StopFailure (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | SessionEnd (observer), 60 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | SessionStart (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | UserPromptSubmit (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | PreToolUse (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | Notification:idle_prompt (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | Notification:permission_prompt (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | Stop (observer), 600 s | none | passed | passed | n/a | unknown (tasks-e67608) |
| Claude Code | `16cf7dae`, no composition (linux) | StopFailure (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Claude Code | `16cf7dae`, no composition (linux) | SessionEnd (observer), 60 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Codex | `166347d9`, `334812c5` (linux) | SessionStart (notice), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `334812c5` (linux) | SessionStart (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `334812c5` (linux) | SubagentStart (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `334812c5` (linux) | UserPromptSubmit (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `334812c5` (linux) | PreToolUse (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `334812c5` (linux) | PermissionRequest (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `334812c5` (linux) | Stop (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `334812c5` (linux) | SubagentStop (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `8f762e62` (linux) | SessionStart (notice), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `8f762e62` (linux) | SessionStart (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `8f762e62` (linux) | SubagentStart (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `8f762e62` (linux) | UserPromptSubmit (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `8f762e62` (linux) | PreToolUse (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `8f762e62` (linux) | PermissionRequest (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `8f762e62` (linux) | Stop (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `166347d9`, `8f762e62` (linux) | SubagentStop (observer), 600 s | all | passed | passed | passed | passed |
| Codex | `1f1c28da`, `8b6b51ee` (linux) | SessionStart (observer), 600 s | all | passed | unsupported (relay-2a834e) | passed | passed |
| Codex | `1f1c28da`, `8b6b51ee` (linux) | SubagentStart (observer), 600 s | all | passed | unsupported (relay-2a834e) | passed | passed |
| Codex | `1f1c28da`, `8b6b51ee` (linux) | UserPromptSubmit (observer), 600 s | all | passed | unsupported (relay-2a834e) | passed | passed |
| Codex | `1f1c28da`, `8b6b51ee` (linux) | PreToolUse (observer), 600 s | all | passed | unsupported (relay-2a834e) | passed | passed |
| Codex | `1f1c28da`, `8b6b51ee` (linux) | PermissionRequest (observer), 600 s | all | passed | unsupported (relay-2a834e) | passed | passed |
| Codex | `1f1c28da`, `8b6b51ee` (linux) | Stop (observer), 600 s | all | passed | unsupported (relay-2a834e) | passed | passed |
| Codex | `1f1c28da`, `8b6b51ee` (linux) | SubagentStop (observer), 600 s | all | passed | unsupported (relay-2a834e) | passed | passed |
| Codex | `1f1c28da`, `8b6b51ee` (linux) | SessionEnd (registry), 3 s | none | passed | n/a | unknown (relay-c17498) | n/a |
| Codex | `8fc96c73`, no composition (linux) | SessionStart (observer), 600 s | none | passed | passed | n/a | unknown (hq-2e7bf4) |
| Codex | `8fc96c73`, no composition (linux) | SubagentStart (observer), 600 s | none | passed | passed | n/a | unknown (hq-fe88ef) |
| Codex | `8fc96c73`, no composition (linux) | UserPromptSubmit (observer), 600 s | none | passed | passed | n/a | unknown (hq-fe88ef) |
| Codex | `8fc96c73`, no composition (linux) | PreToolUse (observer), 600 s | none | passed | passed | n/a | unknown (hq-fe88ef) |
| Codex | `8fc96c73`, no composition (linux) | PermissionRequest (observer), 600 s | none | passed | passed | n/a | unknown (hq-fe88ef) |
| Codex | `8fc96c73`, no composition (linux) | Stop (observer), 600 s | none | passed | passed | n/a | unknown (hq-fe88ef) |
| Codex | `8fc96c73`, no composition (linux) | SubagentStop (observer), 600 s | none | passed | passed | n/a | unknown (hq-fe88ef) |
| Codex | `0cfaaa42`, no composition (linux) | SessionStart (observer), 600 s | none | passed | unsupported (relay-e200ec) | n/a | unknown (hq-a83688) |
| Codex | `0cfaaa42`, no composition (linux) | SubagentStart (observer), 600 s | none | passed | unsupported (relay-e200ec) | n/a | unknown (hq-a83688) |
| Codex | `0cfaaa42`, no composition (linux) | UserPromptSubmit (observer), 600 s | none | passed | unsupported (relay-e200ec) | n/a | unknown (hq-a83688) |
| Codex | `0cfaaa42`, no composition (linux) | PreToolUse (observer), 600 s | none | passed | unsupported (relay-e200ec) | n/a | unknown (hq-a83688) |
| Codex | `0cfaaa42`, no composition (linux) | PermissionRequest (observer), 600 s | none | passed | unsupported (relay-e200ec) | n/a | unknown (hq-a83688) |
| Codex | `0cfaaa42`, no composition (linux) | Stop (observer), 600 s | none | passed | unsupported (relay-e200ec) | n/a | unknown (hq-a83688) |
| Codex | `0cfaaa42`, no composition (linux) | SubagentStop (observer), 600 s | none | passed | unsupported (relay-e200ec) | n/a | unknown (hq-a83688) |
| Codex | `0cfaaa42`, no composition (linux) | SessionEnd (observer), 3 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Codex | `16cf7dae`, no composition (linux) | SessionStart (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Codex | `16cf7dae`, no composition (linux) | SubagentStart (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Codex | `16cf7dae`, no composition (linux) | UserPromptSubmit (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Codex | `16cf7dae`, no composition (linux) | PreToolUse (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Codex | `16cf7dae`, no composition (linux) | PermissionRequest (observer), 600 s | none | passed | passed | n/a | unknown (hq-a83688) |
| Codex | `16cf7dae`, no composition (linux) | Stop (observer), 600 s | none | passed | passed | n/a | unknown (tasks-e67608) |
| Codex | `16cf7dae`, no composition (linux) | SubagentStop (observer), 600 s | none | passed | passed | n/a | unknown (tasks-e67608) |
| Codex | `16cf7dae`, no composition (linux) | SessionEnd (observer), 3 s | none | passed | passed | n/a | unknown (hq-a83688) |
| agy | `9d3afaf8`, `5979e6a2` (linux) | SessionStart (notice), 20 s | all | passed | passed | passed | passed |
| agy | `9d3afaf8`, `5979e6a2` (linux) | SessionStart (observer), 20 s | all | passed | passed | passed | passed |
| agy | `9d3afaf8`, `5979e6a2` (linux) | Stop (guard), 20 s | all | passed | passed | passed | passed |
| agy | `9d3afaf8`, `5979e6a2` (linux) | Stop (observer), 20 s | all | passed | passed | passed | passed |
<!-- route-status:end -->

Claude Code `PostToolUse` and `PostToolUseFailure` and Codex `PostToolUse` stay native hooks: relay keeps their decoders, but their native-only latency delta exceeded the warm bound. Claude Code `SubagentStart`, `SubagentStop`, `PreCompact`, `PostCompact` and `PostModelSwitch` have decoders and no installer binding. Native hook lines stay in place until their route qualifies and their policy owner's equivalence replay passes.

The addressed-delivery composition is an unqualified Claude Code interactive
Stop candidate. Print, other harnesses and idle wakes have independent evidence
requirements. Use manual coordination for an idle session until a wake of
that same binding is qualified.

## Failure modes

| Exit code | Meaning |
| --- | --- |
| `0` | An `allow` reply (with or without `context`, including context returned when publication failed), an `INPUT_TOO_LARGE` failure when validated configuration and budget establish zero guards for `(harness, kind, nativeEvent)` (empty stdout, `INPUT_TOO_LARGE` diagnostic on stderr, uniform across Claude Code, Codex, and `agy`), a Claude Code or Codex `Stop`/`SubagentStop` infrastructure failure on a validated `stop_hook_active: true` retry (empty stdout, diagnostic on stderr), or on `agy` any refusal (`{"decision":"deny"}` on `PreToolUse`, `{"decision":"continue"}` on `Stop`) or non-refusal failure (empty stdout, diagnostic on stderr). |
| `2` | A refusal on Claude Code or Codex (JSON refusal on stdout and reason on stderr), or a CLI usage error on an event other than `Stop`/`SubagentStop`. |
| `1` | (Claude Code, Codex, pi) An error on an event without a refusal channel, an `allow` reply without context whose registry publication failed, or a published Claude Code `Stop` event whose `background_tasks` was unreadable (`BACKGROUND_UNREADABLE`). The guard result stands; exit `1` does not imply the registry is unchanged. |

Infrastructure failures (configuration load or schema, budget, input, normalization, command resolution, spawn, nonzero exit, invalid reply, overflow, timeout, containment) follow one rule per event (`failureReply`, `src/dispatch-failure.js`):

| Event | Infrastructure failure | Explicit policy denial |
| --- | --- | --- |
| `PreToolUse`, `UserPromptSubmit` (and agy `PreToolUse`) | native refusal (fail closed) | native refusal |
| Claude Code / Codex `Stop`, Codex `SubagentStop` | refusal on the first attempt; nonblocking on a validated `stop_hook_active: true` retry | refusal, retry or not |
| agy `Stop` | empty stdout, exit 0 (never `continue`) | `{"decision":"continue","reason"}` |
| `SessionStart` and other events | diagnostic | not available (no refusal channel) |

**Guardless `INPUT_TOO_LARGE`:** When stdin exceeds the 4 MiB outer read bound (`INPUT_TOO_LARGE`) **and** subscriber configuration has already loaded (including an explicitly selected private file with no subscribers), passed schema validation, and passed `checkBudget` for `(harness, kind, nativeEvent)` with zero configured guards for that `(harness, kind, nativeEvent)` (ignoring `tools`, since `tool_name` is unknown above 4 MiB), `failureReply` emits a uniform nonblocking continuation across Claude Code, Codex, and `agy`: empty stdout, `INPUT_TOO_LARGE: native input exceeds byte limit` on stderr (with any earlier diagnostics), and exit `0`, with no notice, observer, or registry mutation. In every other case — including when any guard is configured for `(harness, kind, nativeEvent)` (even a `Bash`-only guard on a > 4 MiB `Write`), when config loading (including an explicitly named missing `--subscribers FILE`), schema validation, or budget validation fails, or for any failure code other than `INPUT_TOO_LARGE` — the fail-closed rules above apply unchanged.

A failure in the dedicated addressed-delivery guard abstains. An explicit
mandatory denial keeps its reason, then mandatory infrastructure failure uses
the native event's failure rule. The optional reason can continue the turn
only after the mandatory guards allow and containment succeeds. An absent or
late service, bad reply, unresolved binding, exhausted optional budget, launch
failure or supervisor failure emits only bounded diagnostic metadata for that
binding. The request remains pending until a recipient acts, it expires, or
the sender withdraws it.

For `Stop`/`SubagentStop` relay reads stdin first, once, with a fixed 250 ms / 4 MiB bound that does not depend on the configuration or budget, and takes the retry flag only from an exact boolean `stop_hook_active` in a parsed JSON object: a string, a number, malformed or oversized input is never `true`. A CLI option error on a hook line that still names a Claude Code or Codex `Stop`/`SubagentStop` answers by the same rule. An unreadable outer input or a relay process killed by the harness is the harness's own outer failure, qualified separately; a lasting refusal is recovered outside the harness with the rollback runbook.

For `agy` (`Adapter.failureExitCode: 0`), every failure that would exit `1` exits `0` with empty stdout and a stderr diagnostic because exit `1` fails `agy`'s `PreToolUse` tool call, while an infrastructure failure on `agy` `PreToolUse` still emits a native JSON denial so the tool does not run unguarded. Because `agy` ignores exit `2` usage errors (failing open), installing an `agy` `PreToolUse` hook requires verifying a live guard denial through the installed command.

`BACKGROUND_UNREADABLE: background_tasks is not a list of {type, status} entries` is a stderr diagnostic, never a thrown error: the event still publishes and observers still run.

**Child termination:** At `min(timeoutMs, remaining)`, or on output overflow, the supervisor sends `SIGTERM` to the subscriber's process group, `SIGKILL` 100 ms later, and waits for the whole group within the 500 ms cleanup reserve ([api.md](api.md#subscriber-containment)). A missing Node executable, a crash before encoding, or the harness's outer timeout leaves the action to the harness's own policy. For hook installation and rollback procedures, see `docs/runbooks/hook-install-rollback.md` in the repository.
