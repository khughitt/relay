# Hook install and recovery

Type: operator guide; document types 1.

Run a dry run first and inspect its JSON artifact. Apply only with an explicit artifact path and no live harness session. Claude targets are the checkout's named settings file; Codex targets the checkout's `hooks.json`, never `config.toml`.

Every installed relay entry names its outer budget twice: `--outer-ms N` in the command, which relay plans its internal deadline from, and `timeout: N / 1000` on the same hook object, which is the harness's own outer timeout in seconds. Both harnesses default an unset timeout to 600 s, so the field is written even where it repeats the default; SessionEnd carries the short profile (Claude 60 s, Codex 3 s). A relay entry whose field drifted from its command is replaced as a whole.

Every installed entry also names the subscriber file (`--subscribers '<absolute path>'`) so the harness's hook shell cannot redirect relay to another configuration; the install refuses a file that is not a 0600 regular file in a 0700 directory owned by you, or that is missing or invalid, before writing an artifact. Moving the subscriber file requires a new install.

When upgrading from a release that discovered configuration, inventory hook entries, extensions, timers, launchers and API callers. Select the new absolute schema-3 file for each. Set `SUBSCRIBERS` to the chosen reconciliation path. Remove OpenCode selectors from new files and retire any old plugin registration before switching. Keep the old executable, file, settings and rollback artifact intact. Requalify the new pair and replace flagless calls only with a release that accepts the flag. For rollback restore the matching executable, file selection and recipe together.

Every installed entry also names the node that runs relay.js: the installer's own, or the one `--node PATH` names (Claude Code and Codex). A node inside a version manager's per-version directory (nvm or n, fnm, nodenv, Volta, asdf or mise, a Homebrew Cellar) disappears when that version is removed, and the harness then reports each hook as a non-blocking failure: the guards stop guarding without a visible error. `relay install` warns on stderr when the node or relay path it writes is such a path. Pass `--node` with a path that survives version changes and runs Node 22 or later (install refuses an older one: a distribution's `/usr/bin/node` can be older). A Homebrew `/opt/homebrew/bin/node` link qualifies, since `--node` writes it unresolved. In an fnm shell, `which node` prints a per-shell link that disappears with the shell; install warns about it too. Avoid a version-selecting shim (asdf, mise, nodenv, Volta) as `--node`: it chooses a version from the directory it runs in, so the version install checked is not necessarily the one each session's hook runs. Otherwise rerun the install after every Node version change. A relay checkout or global package inside a version directory has the same failure; install relay outside it.

After a Codex apply, re-trust the changed hooks in Codex. The installer never writes trust hashes.

Apply checks every target for drift and unsafe file types before saving the rollback artifact. It saves the artifact before changing any target and checks each target again before writing it. A concurrent edit can still stop apply after some targets have changed. Use the saved artifact for recovery.

Rollback uses only the artifact: `relay rollback --artifact FILE`. For each change, `after` restores `before`, `before` is skipped, and any other bytes refuse with `TARGET_DRIFT` naming the path (a symlink or non-file target refuses with `UNSAFE_TARGET`), exit `1`, before that file is touched. A partial cutover (an apply interrupted between targets, or a selected-event install) can therefore be completed with install or recovered with rollback. OpenCode modifies only its server plugin entry; it never touches `tui.json`.

Guard/context bindings require the real capability evidence record for the installed harness version; fixture artifacts are not live capability proof.

Dispatch bindings also require a HookQualification record (`--qualification FILE --session-mode MODE`) whose build results match the platform, the commit this relay was installed from and the subscriber file's digest, and whose contract evidence, merged with the host contract store, admits each route at the installed harness version and session mode, observed or carried from an earlier version with a warning ([adapters.md](../adapters.md#route-qualification)). `--apply` records each changed target, the artifact and the frozen recovery command in the host contract store, where the drift alarm finds them. `--event NAME` installs only the routes that qualify and leaves every other entry, native and relay alike, as it was.

## Cutover with a retained rollback pair

Applying a cutover changes a live harness surface: it needs explicit activation authority at the time, and runs with no live session of the affected harness. Native hook lines (policy commands, ask and connector routes) stay until their owner's policy-equivalence proof passes; an install never removes a native line because its command's basename matches a subscriber. Every value below is data from the authorized installation, recorded in its task, not a literal from this guide.

1. **Prepare the new pair beside the prior one.** Install the new relay at a new versioned path (for example a fresh npm prefix per version, so its lock names the installed commit) and write its subscriber file, in the schema that relay reads ([api.md](../api.md#public-interfaces)), at a new versioned path (a 0600 file in a 0700 directory). Never rewrite the prior relay or its subscriber file in place: `install` refuses (`PAIR_NOT_RETAINED`) to give the prior relay's subscriber file to the new relay.
2. **Record the prior pair.** `node NEW_RELAY pairs --harness HARNESS --target SETTINGS > PRIOR_PAIRS` records each pinned node, relay and subscriber file with its digests. Keep the prior node, relay installation and subscriber file unchanged until the cutover is retired.
3. **Prove the prior pair still runs.** Run the prior relay against its own subscriber file outside the harness, with the plan-only install of a scratch target (`node PREVIOUS_RELAY install --harness HARNESS --subscribers PREVIOUS_CONFIG --target SCRATCH`, adding the flags that relay's own version requires), and confirm it exits `0` without writing the scratch file. The new relay rejects a file of an earlier schema with its migration message; the prior relay may reject the new file; neither is ever pointed at the other's file.
4. **Plan, then apply the cutover.** `node NEW_RELAY install --harness HARNESS --subscribers NEW_CONFIG --target SETTINGS --qualification QUALIFICATION --session-mode MODE [--event NAME]...` prints the artifact; inspect it, then rerun with `--apply --artifact CUTOVER_ARTIFACT`. A selected-event cutover leaves the other events on the prior pair; `relay pairs` then lists both.
5. **Freeze the recovery command** in the task before any session runs the new hooks: `PRIOR_NODE PREVIOUS_RELAY rollback --artifact CUTOVER_ARTIFACT`, run outside the affected harness (from another terminal or harness), using the retained prior node and relay. It needs nothing the cutover changed.
6. **After a rollback,** compare `node PREVIOUS_RELAY pairs` output (or the new relay's, if the prior relay predates `pairs`) with `PRIOR_PAIRS`: every pinned digest matches, and the settings file's bytes equal the artifact's `before` image. A rerun of the rollback skips a restored target; a target edited since the cutover refuses with `TARGET_DRIFT` and is left untouched for the operator.

## Drift alarm

The contract probe ([hook-qualification.md](hook-qualification.md#contract-probe)) raises a drift alarm when a harness version fails a contract check for a route: a desktop notice when it is raised, a line in every later detection pass's output and a daily summary notice while any alarm stays active, and an entry in the host contract store (`node scripts/hook-qualification/contract.mjs alarms` lists the active ones). The alarm names the route, its role, the failed check, the harness version and mode, and each settings file whose hook table wires a relay hook for the route, among the settings files the probe was given (`--settings`, one per harness home on the host) and the store's cutover targets. The alarm keeps every file it named. For each file it gives the cutover recorded at `install --apply` (its artifact, the frozen recovery command and every file that rollback restores), or says that none is recorded.

`relay install` already refuses the route at that version and later ones. The refusal governs only new installs: a route already wired keeps running until the operator acts, because relay never rewires live host hooks on its own. Acting on the alarm changes a live harness surface, so it is the operator's decision, or an agent's with the operator's approval at that time, and runs with no live session of the affected harness.

- **Guard, fail-closed Stop or notice route.** Roll back the cutover that wired it, from another terminal or harness, with the recovery command the alarm names: `PRIOR_NODE PRIOR_RELAY rollback --artifact CUTOVER_ARTIFACT`. Rollback restores each file the artifact changed to its `before` image. That returns the native lines the cutover replaced and reverts every route that cutover installed, not only the drifted one. Reinstalling without the route does not remove it, because install leaves every unselected entry as it was. Afterwards compare `relay pairs` with the pairs recorded before the cutover, as in step 6 above.
- **A file edited since the cutover.** Rollback refuses it with `TARGET_DRIFT` (or `UNSAFE_TARGET` for a symlink or non-file target) and leaves it untouched. The same applies when the alarm names no recorded cutover. Edit the relay `hook` command whose last argument is the route key out of that file's hook table by hand (under the route's native event; for `Notification:idle_prompt`, the `Notification` group that selects `idle_prompt`), or plan a new cutover from the current file.
- **Hold the harness.** Alternatively, keep the harness at the last version where the check was observed until a fix lands and a probe passes.
- **Observer route.** An observer cannot block the harness, so it may stay wired; the alarm says so, and it stays active until the route recovers.

Then check recovery:

```sh
node scripts/hook-qualification/contract.mjs recovered --alarm ALARM_ID --settings FILE [--settings FILE]...
```

Give it the same `--settings` files the timer's pass declares. It rereads every declared settings file, every recorded cutover target and every file the alarm has named. It clears the alarm when the installed harness is at a version where the check is observed (`passed` or `not-applicable` at exactly that version and mode), when the alarm's version is no longer installed and the installed version's probe records the check `passed` or `not-applicable`, or `drift` while the installed version's own drift alarm for the route is active (whatever files the alarm names), or when the alarm has named at least one settings file and no relay hook for that harness carrying the route key remains in any file it read. An alarm that named no file (its scan found no wiring) is not cleared by the scan, because finding nothing there means the scan missed the route's hook table, not that the route was removed: declare the missing file with `--settings`, or hold the harness at an observed version. A file it cannot read counts as still wired. Otherwise it exits `1` with the reason, and the alarm stays active. Each detection pass runs the same check before it raises the alarm again.

## Activating session handles (registry schema 2)

Before a schema-2 relay publishes on a host where tasks' relay identity is on
(`[identity] relay = true` in tasks' host config), every `tasks` binary that can run
there must carry the session-process walk shipped in tasks 0.2.0 (the tasks project
task "relay schema 2 and the session-process walk"): check each `tasks` that each
harness's environment resolves on `PATH` with `tasks --version`, not only the main
checkout's. The precondition is met only by tasks 0.2.0 or later. An older tasks refuses a schema-2 registry
for new claims, but can still continue a claim it already holds from process proof
alone, and its older walk can prove a nested session to be its parent. A host with
the opt-in off is not exposed.

After upgrading relay, run `relay reap --subscribers "$SUBSCRIBERS"` once. It replaces a schema-1 registry with an
empty schema-2 one and names every dropped agent on stderr; each live session
reappears with its own handle at its next hook event. No session restart is needed.

## Activating Codex worker rows

Codex workers get their own registry rows (`scope: "worker"`, see
[adapters.md](../adapters.md#event-mappings)). Before relay hooks run under Codex on a
host where tasks' relay identity is on:

1. Every `tasks` binary each harness resolves on `PATH` carries the worker-scope and
   thread-hint tie-break change (the tasks project task "Accept relay Codex worker rows:
   worker scope and thread-hint tie-break"). An older tasks refuses the whole registry
   while any worker row exists, Claude sessions included.
2. Every relay writer on the host resolves to a relay with worker rows: the installed
   hook command of every harness (Claude Code settings, Codex `hooks.json`, agy and pi
   wrappers), every `relay reap --subscribers FILE`, and every package that depends on relay and
   calls `applyEvent` or `reapRegistry` (familiar pins its own). List each writer with
   the relay path it runs. An older writer refuses a snapshot holding a worker row with
   `INVALID_SCHEMA` and writes nothing: its hook reports the diagnostic, its observers
   are skipped, and `relay reap` and `relay list` fail until it is upgraded.
3. Install the Codex hooks, which now include SubagentStart and SubagentStop. A guard on
   Codex `turn-end` needs a passed SubagentStop refusal probe in `--evidence` as well as
   Stop's. Re-trust the changed hooks in Codex.
