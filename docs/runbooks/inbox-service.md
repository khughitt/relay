# Interaction inbox service

Type: operator guide; document types 1.

`relay serve` owns the durable inbox and private local socket. HTTP is optional and
binds only `127.0.0.1`; relay ships no phone client. The Claude terminal route has
passing capability evidence for 2.1.332 and user-present tailnet acceptance evidence from 2.1.296. This runbook
describes operation: the user unit, phone access and its rollback, the Claude question
route, desk commands, recovery, the quiet-host verifier, the admission settings and the
Codex connector. The package installs no unit, tailnet service or live hook. The
contracts it operates are [questions.md](../questions.md) (messages, lifecycle, socket
and HTTP) and [holds.md](../holds.md) (quiet-host holds and broadcasts).

## User unit

Put this unit in `%h/.config/systemd/user/relay-serve.service`, replacing the checkout,
host, tailnet and login placeholders. `%h` is expanded by systemd; the unit's PATH
must resolve Node >=22 (the example uses `/usr/bin/env node`).

```ini
[Unit]
Description=relay serve: interaction inbox

[Service]
ExecStart=/usr/bin/env node %h/<relay checkout>/bin/relay.js serve
Environment=RELAY_HTTP_PORT=3340
Environment=RELAY_SERVE_HOST=<host>.<tailnet>.ts.net
Environment=RELAY_SERVE_LOGIN=<tailscale login>
Restart=on-failure

[Install]
WantedBy=default.target
```

The service needs no phone settings. With none of `RELAY_HTTP_PORT`, `RELAY_SERVE_HOST`,
`RELAY_SERVE_LOGIN` and `RELAY_CLIENT_DIR` set, `relay serve` serves the socket and the
CLI and opens no network listener. Leave out the three `Environment` lines above to run
it that way. Each of the other three settings fails configuration without
`RELAY_HTTP_PORT`.

Use the same `RELAY_STATE_DIR` in the unit and CLI when overriding the default
XDG state path. The chosen state directory must be owned by you and mode 0700;
existing unsafe directories are rejected, never silently chmodded. Inbox files
and `serve.sock` are 0600. To operate the unit:

```sh
systemctl --user daemon-reload
systemctl --user enable --now relay-serve.service
journalctl --user -u relay-serve.service
```

SIGTERM/SIGINT stops new work, drains active requests/writes and releases the service
lock. To stop it, use `systemctl --user stop relay-serve.service`; disable it with
`systemctl --user disable relay-serve.service`. A user manager must remain running
for phone access when no desktop session is active.

## Phone access

The host and phone must be in the private tailnet, with MagicDNS and HTTPS
certificates enabled. Expose only the loopback HTTP listener with Tailscale Serve:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:3340
```

Remove that mapping with:

```sh
tailscale serve --https=443 off
```

On any HTTPS port other than 443, `RELAY_SERVE_HOST` includes it, for example
`<host>.<tailnet>.ts.net:8443`. Tailscale passes the incoming Host through, and the
phone's Origin is then `https://<host>.<tailnet>.ts.net:8443`. Host, login and Origin
comparisons are exact, including case and port. Any `X-Forwarded-*` header or
Tailscale identity/Funnel header marks a request as proxied; the configured Host
and login must match and Funnel is refused. POST and PUT require a matching Origin,
`application/json`, and at most 64 KiB of body bytes. See the
[HTTP contract](../questions.md#http-protocol-and-guard) for routes and errors.

Set `RELAY_CLIENT_DIR` to an absolute static-client directory if a client is supplied
separately; its files use the same guarded origin. Without it, the API still runs.
A sleeping host serves nothing. Clients should show their last sync and retry with
the same `answerId` after reconnecting; expiry runs before a queued answer is applied.

## Phone endpoint rollback

A separate phone adapter can serve the phone in place of relay's built-in HTTP. It
reaches the inbox through the [public inbox protocol](../questions.md#public-inbox-protocol)
and binds the same loopback port that the built-in listener used, so the operating
system allows only one active phone endpoint.

Rolling the phone endpoint back is a configuration change on the running relay, never a
relay downgrade: stop the adapter, restore the service's HTTP settings and restart the
service.

The rollback window opens at the authorized cutover from built-in HTTP to the adapter.
The rollback window closes on the evidence that the adapter's cutover plan defines:
qualification of the split services and the user's acceptance of the rollout. Every relay
release keeps built-in HTTP until the rollback window closes, so the release the service
runs can always serve the phone again. Record that release as the rollback artifact at
cutover, and again at each relay upgrade while the window is open. Never record a release
older than the one the service runs.

These rules cover the phone endpoint only. An open rollback window places no condition on
the quiet-host verifier or the admission settings below, which have their own gates.

## Installing the question route

Run `docs/runbooks/answer-route-probes.md` first, including after a Claude
Code upgrade. The recorded five passing rows are for 2.1.332; an unknown/new version
requires fresh evidence. Terminal-answer and deny-stops gate PreToolUse, receipt gates
PostToolUse, release enables handback, and under-denial records behavior only.

Plan against an explicit settings target and private subscriber file, inspect the
returned JSON artifact, then apply it with an explicit artifact path:

```sh
relay install --harness claude-code --subscribers /path/to/subscribers.json --target /path/to/settings.json --evidence docs/evidence/claude-code-answer-routes.json --with ask > /path/to/ask-install-plan.json
relay install --harness claude-code --subscribers /path/to/subscribers.json --target /path/to/settings.json --evidence docs/evidence/claude-code-answer-routes.json --with ask --apply --artifact /path/to/ask-install-applied.json
```

`--evidence` names one record for the installed Claude Code version. The committed
route record holds only the route rows (`probes: []`), which is enough while no guard
subscriber matches PreToolUse. With a guard subscriber, the same record must also hold
the passed dispatch probes for that version (`refuse` and `context` on PreToolUse at the
installed budget, from the guard probe's evidence record). Combine the two records,
refusing a harness or version mismatch, and pass the result as `--evidence`:

```sh
jq -s 'if .[0].harness != .[1].harness or .[0].version != .[1].version
  then error("evidence records differ in harness or version")
  else .[0] + {routes: .[1].routes} end' \
  /path/to/dispatch-evidence.json docs/evidence/claude-code-answer-routes.json > /path/to/evidence.json
```

Every `relay install --harness claude-code` reconciles the route. Without `--with ask`
the plan removes the relay `ask` entries installed before, and keeps the dispatch hooks.
After a Claude Code upgrade, `--with ask` refuses until fresh route evidence is
recorded; run the install without it to take the unprobed route out in the meantime.

Run these from the checkout so the evidence path resolves. Apply with no live harness
session after artifact inspection. The subscriber file must be a 0600 regular file
in a privately owned 0700 directory. The route is supported only for Claude's
interactive terminal in v1. Installed hook commands use the installer's Node path;
removing that runtime requires reinstalling the hooks. This route records and
delivers decisions; it grants no authorization. Because Claude Code keys answers by prompt text, a Claude `AskUserQuestion` form carrying duplicate question text is rejected by the route and passed through to the native terminal UI even while presence is away.

Rollback uses the applied artifact, preserving unrelated settings:

```sh
relay rollback --artifact /path/to/ask-install-applied.json
```

Rollback restores only bytes matching the artifact's `after`; an already restored
`before` is skipped, and other bytes refuse. See the
`docs/runbooks/hook-install-rollback.md`.

## Presence and desk commands

Before leaving the desk, run `relay presence away`; on return, run
`relay presence here`. Presence is persisted; the initial default is here. Here
passes new native questions to the native UI. Detached questions (`native: null`)
are stored in both modes and survive the asking process exiting. Existing pending questions stay pending:
use `relay inbox defer ID` to return one to the native UI when handback is available.
Away routes new questions into the inbox.

The phone can read `GET /v1/presence` and set `PUT /v1/presence` with JSON
`{"mode":"away"}` or `{"mode":"here"}` and the guard's matching Origin.
`relay inbox list`, `relay inbox show ID`, `relay inbox answer ID ITEM=VALUE...`,
`relay inbox defer ID` and `relay inbox withdraw ID` provide the desk surface;
`relay inbox ask --file PATH` posts a detached question envelope from a JSON file,
and `relay inbox take ID` consumes its saved answer. Native files and malformed
or unknown-field messages are refused before connecting; detached party direction
and future timestamps are service checks, so a wrong-party file costs one
connection and reports service unavailability first when the service is down.
File errors name the file and retain a single filesystem-code prefix.
`relay inbox answer` accepts `--surface cli|terminal` (default cli), including
with `--decline`. Use terminal when relaying a person's answer from a session.
`relay inbox withdraw` accepts `--reason user|asker` (default user); asker uses
the question's agent sender. The socket still trusts same-user clients and
HTTP still assigns phone/desktop itself; CLI surface is not authenticated origin.

`relay inbox` alone is a usage error. `--since SEQ` is an integer durable sequence,
not a date. `--json` preserves machine states; human output distinguishes “answer
saved”, “handed to the agent”, “the agent received it” and “handed, receipt not
confirmed”. Only consumed means confirmed receipt. If answer, defer or withdraw
loses to a saved answer, exit 1 shows the winner's values, surface and save time;
JSON preserves the usual error kind/detail and adds the saved entry at `error.entry`.

Detached questions expire at no later than createdAt plus seven days, and the
service refuses createdAt more than one second ahead of its queued operation
time. Pending expiry is expired; saved-answer expiry is undeliverable and keeps
the answer. Take consumes answered or undeliverable with no native handoff;
repeated take is unchanged. A revision mismatch saves a `refusal:STALE` attempt
row before returning the error, without rejected answer content. Identical
refused retries count again; these rows cannot identify unique answers or surfaces.
The inbox CLI copies the saved revision, while HTTP or direct socket clients can
submit a stale one.

## Recovery

`inbox/rejected/` holds entries that failed validation or supersession reconciliation.
The service reports their filenames and reasons and never cleans this directory
automatically. Preserve them for diagnosis; do not move them back without resolving
the rejection. Terminal entries older than 30 days are pruned separately, except
predecessors referenced by nonterminal replacements.
The 30 days run from the last durable change. Taking an undeliverable answer
restarts that window; repeated take does not. Once pruned, take returns NOT_FOUND.
Older relay versions can quarantine entries with take/refusal histories; use a
version that understands these entries rather than downgrading against the store.
On upgrade from versions that accepted uppercase UUIDs, startup quarantines
entries with uppercase UUID text and can quarantine pending replacements whose
predecessor failed validation. A stored Claude Code question whose expiry exceeds
`createdAt + 23 h` can still load, but resending it returns `ID_CONFLICT` because
the resend is clamped. Versions predating the `answered → undeliverable` expiry
transition can quarantine entries with that history.

`STORE_FAILED` stops the service after a failed durable write; restart reconciles
what reached disk before accepting clients. Startup syncs every directory on the
configured absolute state path that can hold a link relay created, including
recursively created directories and links left by interrupted initialization: the
state directory, the inbox, and each ancestor whose child on the path is owned by the
service's uid and which that uid may write. A non-root service skips ancestors
it cannot write, such as another user's 0711 directory. A root service treats
each ancestor as writable and syncs `/` if its child on the state path is
root-owned. A sync failure refuses startup.
Every acknowledged write is durable.
Preserve `inbox/seq`, entries, rejected files and presence during recovery; never
reset the counter or treat a published answer as rolled back.

`SERVE_RUNNING` means a live service holds `serve.lock`; use that instance or stop
its unit rather than deleting its lock. A stale `serve.lock` after a crash is reclaimed
on the next start only when qualified process evidence proves its holder dead. Age
alone is not proof; unknown holders remain protected.

For `LOCK_REPAIR_REQUIRED`, follow the quiescence, ownership, preservation and exact-file
rules in [registry lock repair](registry-lock-repair.md). That runbook's script targets
`agents.lock` and `agents.lock.reclaim`; a service-lock incident instead concerns
`serve.lock` and `serve.lock.reclaim` under the same `paths().stateDir`. Stop all relay
writers first, diagnose and preserve the tokens, and remove only the diagnosed pair
under that procedure. Preserve the registry and inbox data. Never sweep control or
temporary files with a wildcard. Restart the unit and inspect its journal before
restoring hook invocations.

## Versions that can open the live store

The quiet-host verifier and the admission settings below let the service store new kinds
of entry, which a relay version that predates them quarantines. Their gates are therefore
checked against every relay version that can open the live store: the running release and
each version the host's service rollback allows. The host's service rollback record names
those versions. Each of these gates also needs the inbox backed up with a tested restore
and the user's approval of the activation at that moment.

## Quiet-host verifier

Set `RELAY_HOLD_VERIFIER` only in the service environment. It names the
absolute path to HQ's executable and requires an executable file. The service
refuses a new hold or extension when the setting is absent or the verifier
cannot authorize it. Recovery, explicit closes and expiry use the persisted
request and remain available during verifier loss.

Keep the production setting unset until the gate for live writes is met. Before
any live writes, every relay version that can open the live store, including any
the host's service rollback allows, must round-trip the new quiet-host entries
without quarantine or rewrite. The rollback procedure also needs the inbox
backup and tested restore, and authorization for activation. The
[socket and verifier contract](../holds.md#quiet-host-socket-contract)
describes the isolated fixture interface.

## Addressed admission

Two service settings admit new addressed entries. Each accepts `0`, the
default, or `1`; other values fail configuration.

- `RELAY_ADDRESSED_ADMISSION=1` admits new addressed questions between agent
  sessions.
- `RELAY_ADDRESSED_NOTICE_ADMISSION=1` admits new addressed notices. It takes
  effect only with `RELAY_ADDRESSED_ADMISSION=1` as well. Question admission
  alone never admits a notice.

Until the steps below are done, set either to `1` only on disposable stores for
verification. Turning a setting back to `0` refuses new entries with
`ADMISSION_DISABLED`. The current reader still reads, acknowledges, withdraws
and expires existing entries. Before the first production admission:

1. Back up the inbox with a tested restore.
2. On a disposable copy of the store, round-trip representative existing
   records and new notices through the reader that will run, and confirm it
   loads them without quarantine or rewrite.
3. Confirm that every relay version that can open the live store, including any
   the host's service rollback allows, round-trips the new entries without
   quarantine or rewrite.

Once notices exist, roll back only to a notice-capable reader. Restoring the
backup instead needs a reconciliation that keeps every write made since the
backup; an older reader would quarantine the notices. Installing the notice
presenters is a separate step that needs its route qualification
([adapters.md](../adapters.md#addressed-notice-routes)). The
[addressed notice contract](../questions.md#addressed-notices) describes
the lifecycle and socket operations.

## Broadcast admission

`RELAY_BROADCAST_ADMISSION` is a service setting for informational broadcasts,
shared-subsystem holds and save-for-shutdown requests. Unset or `0` disables
new issuance. Until the production conditions below are met, set `1` only on
disposable stores for verification. Other values fail configuration. Strong
holds also require an authorized reply from `RELAY_HOLD_VERIFIER`. Reading and
reconciling existing records remains available with admission disabled.

Before production issuance, confirm that every relay version that can open the
live store, including any the host's service rollback allows, round-trips the
new entries without quarantine or rewrite, verify the readers on all sharing
hosts, and back up the inbox with a tested restore.

## Codex blocking question connector

The four opt-in absolute paths are `RELAY_CODEX_BIN`, `RELAY_CODEX_HOME`,
`RELAY_CODEX_SOCKET` and `RELAY_CODEX_EVIDENCE`. All absent leaves Codex off;
partial or malformed paths fail configuration. The evidence path names
`docs/evidence/codex-question-0.166.0.json` from this build. Admission checks its
pinned digest, exact executable bytes/version, private home, owned Unix listener
and the native PID record's actual process birth identity. Missing or ambiguous
identity fails closed. The owned daemon PID record may be0644; group/other write,
foreign ownership, symlink, oversize or unstable reads refuse. Its permissions
are never changed. This exception does not relax socket or inbox privacy.
Relay never starts, updates or reconfigures Codex or reads
authentication files. This Linux qualification has no permissive platform fallback.

With valid evidence, relay joins only loaded threads observed Active with
WaitingOnUserInput and admitted by a live Codex registry row, away presence,
Plan provenance and supported form. Registry rows establish admission, not which
thread a TUI displays. Ephemeral feature sources `system` and `thread_title` are
excluded. Provenance waits at most five seconds for the earlier call line;
unidentified/unsupported requests stay native. Unselected automatic attachments
are released immediately without retaining their content. Selected subscriptions
are released once the question settles and its turn end is observed; relay does
not keep idle threads loaded for later receipts. On startup, a thread with only
receipt histories stays on read-only reconciliation; its initial waiting episode
stays native. A newly observed non-waiting to waiting transition can admit a new
question, with no authority inherited from the old history.

0.166.0 has no atomic loaded-only join. The accepted residual is an unload during
resume when the effective thread delay is shorter than resume latency and both
the turn ends and all other subscribers leave. No timing bound is claimed. First
join requires a qualifying pending replay during resume; reconnect requires the
stored exact tuple. Missing or changed replay releases the subscription, emits
content-free `CODEX_JOIN_RACED`, and never retries that waiting episode. An atomic
loaded-only join must replace this residual when available and re-proved.

An answer is durably marked handed before its sole guarded response. Only the
actual exact-call answer map plus the observed exact protocol turn end confirms
consumed, including after unsubscribe. Without that transition it stays
unconfirmed. Defer sends nothing and leaves native answering available; later
native answers update released history. Socket loss alone proves no asker loss.
A validated daemon replacement settles pending/saved lifecycle, while handed
stays unconfirmed without receipt. Public clients receive no private owner,
generation, rollout path or question-id mapping metadata.

`CODEX_DISABLED` leaves ordinary inbox routes serving when admission fails;
`CODEX_CONNECTION` indicates unavailable qualified connection. Diagnostics carry
no question/output content. Rollout bounds remain 1 MiB per line, 64 MiB per file,
and 16 retained paths/64 MiB charged bytes service-wide; exhaustion stays unknown.
See `docs/runbooks/answer-route-probes.md` and the
[Codex question route](../questions.md#codex-question-route).
Gate 7 real-model/phone/native-desktop acceptance and integration require separate
approvals; this implementation does not authorize installation or activation.

The current supported version is exactly 0.166.0. Its default unload delay is
60 seconds; relay does not change it or infer a timing guarantee. See
`docs/runbooks/codex-question-reproof.md`; Gate 7 real-model/phone/native-desktop live host validation requires separate user approval.
