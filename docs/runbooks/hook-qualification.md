# Hook route qualification

Type: operator guide; document types 1.

How to produce the latency evidence a HookQualification row's `latency` check needs ([adapters.md](../adapters.md#route-qualification)). The runner and judge launch only local synthetic processes: no model, harness session or network request, and no host settings change. The results are **transport evidence**: fixture programs stand in for policy commands, so a policy route's own cost is replayed by its owner before that policy's cutover. The frozen workload and Binding bounds are `scripts/hook-qualification/workload.json` (`qualification`); changing a bound needs a reviewed plan amendment before any remeasurement.

## Inputs

1. **Fixture programs.** `node scripts/hook-qualification/run.mjs --prepare --output DIR` writes `DIR/fixture/bin` (guard, notice, observer, native reader, the timeout program with a grandchild, and `relay`, the addressed guard's stand-in) and `DIR/fixture/programs.json`, which records each program's digest and the digest of the work it does apart from its reply encoding. Write subscriber configs under `DIR/fixture/config` (0600 files in a 0700 directory) naming those programs: for a deployed relay, in the schema that relay reads; for the candidate, a schema-3 **template**.

   A template's `searchPath` names `@WORK@/bin` (the route's own directory, which holds the timeout program), `@FIXTURE@/bin` and the system directories, for example `["@WORK@/bin", "@FIXTURE@/bin", "/usr/bin", "/bin"]`. A placeholder is accepted only as exactly one of those two entries, so one template and one digest serve every host. The runner writes each host's copy with absolute paths, loads it with the candidate's own loader and records both digests (`candidate.configSha256` for the template, `candidate.measuredConfigSha256` for the copy). Before any sample it resolves every subscriber of the measured, empty, speculative and failure configs with the candidate's own resolver, and refuses the run (`candidate subscriber NAME selects PATH, not the prepared program`) unless each selects the prepared program with its recorded digest; the missing-command subscriber alone must select none. What it credits is the program selected (`candidate.selected`), not a name on `PATH`: the candidate relay's own hook runs with a `PATH` that holds no fixture program. The baseline and the native branches the candidate keeps run with the controlled `PATH`.

   This runner measures schema-3 candidates only; measure an earlier relay with the scripts of a commit that reads its schema. The runner refuses a deployed subscriber config of schema 3 before any condition runs: its file could select another program than the fixture's while the fixture's work is credited, and the runner binds only the candidate's resolver. Bind the deployed side before the first qualification against a deployment that reads schema 3.
2. **A manifest set per host** (`{schema: 1, host, manifests: [...]}`), one frozen manifest per route in `scripts/hook-qualification/baseline.mjs`'s shape plus:
   - `inventory.relayedEvents`: the events the host's deployed settings already run through relay, read from the active settings file. An event listed there is measured against `deployed-relay-plus-native`; any other against `native-only`.
   - `fixture` (the fixture directory, relative to the set file), `candidate.config` (the template) and its `candidate.configSha256`, `payload` (the native payload object) and optional `padField` (the path of a string field padded to the declared input size).
   - for a deployed baseline: `deployed.config` (the fixture config the deployed relay runs), `deployed.fileList` (the frozen `sha256  path` list of the deployed package's `package.json`, `bin/` and `src/`, whose sha256 is `deployed.packageSha256`) and `deployed.outerMs`.
   - branch `argv` may use `@NODE@`, `@DEPLOYED@`, `@FIXTURE@`, `@CONFIG@` and `@CANDIDATE@`; a native branch names its fixture program in `fixture` and says whether the cutover replaces it (`migrates`). A branch with `migrates: false` runs unchanged on both sides.
   - `noSubscriber.candidate` (and `noSubscriber.deployed` for a deployed baseline): empty configs for the required no-subscriber diagnostic.
   - optional `candidateOnly: "candidate:addressed-delivery"`, on a Claude Code `Stop` manifest with a `deployed-relay-plus-native` baseline only. See [Candidate-only addressed guard](#candidate-only-addressed-guard).

   Each host freezes its own manifest from its own deployment; never reuse another host's manifest or deployed identity.

### Freeze a Claude Code Stop or SessionStart manifest

Prepare the fixture programs with `run.mjs --prepare` and keep the route inputs together in a private scratch directory. Use a schema-1 set containing one route template. Keep its session mode, schedule evidence, payload, branch definitions, replacement map, candidate config digest and no-subscriber config names. The template uses `fixture: "fixture"` and includes a `deployed-relay` branch. Put the normalized candidate template and both sides' empty configs beside the route template, along with `deployed-stop.json` or `deployed-sessionstart.json`, which substitutes fixture commands for the selected deployed subscribers. Each side's files use its own relay's schema, so the two empty configs differ when the schemas do. Keep the original config bytes for each input so the candidate digest matches.

From the measurement host, give the freezer a saved snapshot of the active settings and either of these settings records.

- `--settings-identity FILE` reuses a frozen `settings` record with `repository: "hq"`, `commit`, `path` (relative to hq), `blob` and `liveSha256`. An optional `from` names the earlier capture. The freezer checks the snapshot digest, hq HEAD, the committed blob and the cleanliness of that path. Clean means the filtered live file equals the index and the index equals HEAD (`git diff --quiet` and `git diff --cached --quiet`), as for the wiring check. `git status` is not used, because it can list a file whose filtered content is committed. It reads the saved snapshot directly.
- `--settings-source FILE` uses an operator capture. If the host's settings are unavailable over SSH, its operator saves the active settings bytes and a separate text file containing the resolved absolute source path within their hq checkout. The freezer checks that the source maps to a clean committed path and records the snapshot digest and the checkout identity. Use the snapshot and source from the same capture.

```sh
node scripts/hook-qualification/run.mjs --prepare --output PREPARED
node scripts/hook-qualification/freeze.mjs \
  --snapshot CAPTURE --settings-identity IDENTITY --hq HQ_CHECKOUT \
  --version HARNESS_VERSION --template ROUTE_TEMPLATE \
  --fixture PREPARED/fixture --output NEW_BUNDLE
```

Use `stop-manifest.json` or `sessionstart-manifest.json` in the new bundle as the pilot's manifest set. The freezer prints its SHA-256 and keeps the deployed package, raw config and package hash list beside it. The deployed configuration and the deployed fixture configs are validated and matched by that captured package's own exports, the candidate's, rendered with stand-in directories, by this checkout's, so the two sides may read different subscriber schemas. The candidate files in the bundle are the templates, byte for byte. The bundle is local to the capture host, with fixture configs written as 0600 in a 0700 directory. Use a new bundle directory for each capture.

The route map uses the observed handler order and refuses a changed matcher, command shape or composition. Stop maps hq's Donor-2 composition: one deployed relay entry, which runs familiar, the Tasks claim guard and harness-state-refresh, beside the native `turn-pause` entry. For SessionStart, one `claude-sessionstart` handler maps to the halt, stale-lore and index-repair fixture branches in that order. They run in parallel under the existing qualification schedule, preserving the conservative baseline from the SessionStart timing proof. Extend the map and supply a matching template and configs when adding a route or changing its native composition. The manual manifest format above also supports routes outside this map.

### Candidate-only addressed guard

The addressed Stop guard is new policy with no counterpart in the deployed route, so equal-work pairing cannot account for it. A Stop manifest declares it with `candidateOnly: "candidate:addressed-delivery"`. Its replacement map still pairs every other invocation one-to-one, and no entry may also credit the addition. The candidate template carries the guard as relay validates it: `addressed-delivery`, purpose `addressed-delivery`, role `guard`, the exact argv `relay addressed stop`, Claude Code `Stop` only, and after every other matching Stop guard. The prepared `relay` stand-in accepts exactly `addressed stop`, does the guard fixture's work and writes one note starting `addressed-delivery`.

The freezer and runner refuse the declaration when the candidate config lacks that exact guard, when another matching Stop guard follows it, when any deployed configuration already runs `relay addressed` or the addressed purpose, when the guard is the first candidate subscriber (the failure probes replace that one, and must replace a retained subscriber), or when the candidate does not select the prepared `relay` program. Each warm, cold and concurrent sample of such a route records `addressedInvocations`: a candidate sample is healthy only with exactly one, and a baseline sample only with none. The result adds an `addition` record (invocation, subscriber, selected program path, program and work digests). The judge requires that record in every result, the stand-in's work digest, identical addition metadata across hosts and runtimes, and the per-sample counts. The deltas and absolute bounds are unchanged, so the guard's overhead is charged to the candidate. A manifest without the declaration is judged exactly as before.

The historical owner stand-ins keep their 1,000 ms fixture limits, and the addressed stand-in uses 750 ms, so the candidate admits at the 20 s measurement budget. That admission is transport evidence only. The full donor's real owner commands need 23,000 ms of subscriber admission and are qualified natively at the deployed 600,000 ms Stop binding.

## Pilot, then measure

Run every command from a checkout at the candidate commit, once with Node 22 and once with the development runtime:

```sh
node scripts/hook-qualification/run.mjs --candidate CHECKOUT --baseline-manifest SET --workload scripts/hook-qualification/workload.json --output OUT --pilot
node scripts/hook-qualification/run.mjs --candidate CHECKOUT --baseline-manifest SET --workload scripts/hook-qualification/workload.json --output OUT --measure
```

`--pilot` runs one case of every condition (supervisor alone, warm, fresh-process cold, missing first command, timeout with grandchild, a concurrent batch and the no-subscriber diagnostic) and reports each problem; read it before measuring. `--measure` runs the frozen counts. `--route HARNESS:EVENT` (repeatable) selects routes; it never changes their workload. Each route runs in its own process under the table's 10-minute wall bound and names itself for the harness by writing the harness command to its `/proc` comm. The name is written after startup because Node 24 and later rename the main thread then (for example `node-MainThread`). Its command line stays the runner's own. Before timing anything, the route checks that a hook-shaped child (a node process under `/bin/sh`, resolving with the candidate's adapter) finds the route process itself as its session. A route whose hooks would resolve no session, or an outer one such as the Claude Code session that launched the runner, refuses. Each result records that check as `harnessAncestor`, and the judge fails a result without a passing one. The route writes `OUT/<harness>-<event>/<runtime>.json` with raw samples, load snapshots, the candidate commit, both candidate config digests, the programs selected, the manifest set's digest and the fixture work digests. A rerun skips a route already written for the same commit, manifest set and mode; never mix samples from different runs. The runner owns cleanup of every process it starts, including baseline branches and the timeout program's grandchild: it records survivors before reaping them and marks that sample failed.

Measure on an otherwise idle host. A contested host gives unusable evidence and an operator scheduling action, not a pass; a refused or failed run is diagnosed from what it completed before any rerun.

## Judge

`node scripts/hook-qualification/judge.mjs RESULT.json...` judges one route from every host's and runtime's result and exits `0` only when it passes: at least two hosts, each with a Node 22 and a development-runtime run, one clean candidate commit and config template, a measured config digest in every result, each host against its own manifest and its exact deployed package, the harness's verified branch scheduling (Claude Code runs matching hooks in parallel), the replacement map's work on both sides with the same fixture work per invocation, every condition's exact sample count with no failed, excluded or surviving call and no candidate failure diagnostic, warm samples in one runtime directory and every cold sample in its own, and every bound. One host's results never qualify a route. For a declared addition it also requires the addition evidence described under [Candidate-only addressed guard](#candidate-only-addressed-guard). Its `evidence` lines (`host=NAME outerMs=N runtime=... commit=... template=... measured=...`, naming the budget and both candidate config digests) are what the HookQualification row's `latency` check cites; a failed route keeps `latency` non-passed with an open owner and the failing bound as its reason.

## Another host

For a host this session cannot run on, hand its operator the candidate commit, the route template, fixture config inputs and this guide. The operator captures that host's own settings and deployment, prepares and freezes the fixture bundle, runs the pilot and the measurement on both runtimes, and returns the `OUT` directory. Its results join the judge beside this host's.

## Another harness version or session mode

The runner launches no harness, so each host's installed harness version and the session mode its manifest names are recorded, not exercised, and the two hosts of one result may record different versions (design revision 7). A passed two-host result supports the latency column of a row at version V and session mode M (same platform, event and role, outer budget no smaller than the measured one) only when every condition below holds **for each host separately**, against that host's own frozen manifest, established at V and M. Support never chains: every condition is checked against the measurement's own frozen inputs, never against an earlier supported row.

1. **Relay commit.** The row's tested relay commit is the commit both hosts measured.
2. **Hook wiring.** The host's live hook lines for the event, its deployed relay artifact and its subscriber config are unchanged from its frozen manifest. For hq-managed Claude settings, which hq commits through its `harness-state` clean filter, check the recorded commit and blob, that the filtered live file equals the index (`git diff --quiet`) and the index equals HEAD (`git diff --cached --quiet`), and that the blob's `hooks` table equals the frozen snapshot's. `git status` and the live file's raw sha256 both change with stripped model and effort state. In addition, whether or not V or M differ from what the manifest recorded, the harness at V in M must select, for each matcher case of the binding, exactly the native hook entries of the frozen settings (baseline) and of the candidate settings, with their timeouts. Check this entry by entry with a selection probe (recorders in place of every command), then account for every replayed branch through the manifest's recorded fixture mapping, which may split one entry into several branches.
3. **Candidate.** The row's subscriber composition normalizes to the measured candidate config, whose digest the row's evidence names.
4. **Scheduling.** How the harness runs matching hooks for the event at V in M (the judge's `schedules` kind, parallel for Claude Code) is the kind the measurement assumed, from its cited source or a live probe.
5. **Input.** Relay at the measured commit decodes each manifest's timed input, rebuilt as the runner builds it (the run's own `cwd` and padding), to the expected decoded event recorded with the row. For every matcher case of the binding, live native payloads observed at V in M carry no decoded field or decoded entry shape that the timed input lacks. A matcher case not shown leaves latency `unknown` for the whole row.

#### Committed support-check commands

Run the decoder from a checkout containing this reviewed tooling; a historical measured checkout may predate `decode.mjs`. Pass the measured relay checkout explicitly as `--candidate` so normalization uses the measured code, and pass the exact workload file used by that measurement. Each positional argument is a manifest set, optionally followed by `=` and the fixture directory the runner actually used: `resolve(dirname(ORIGINAL_MANIFEST_SET), manifest.fixture)`. Use that override whenever an archived bundle has moved, because fixture-relative `cwd` bytes are part of the timed input. Do not substitute a `prepare.json` output path merely because it exists: the original manifest may have been frozen elsewhere, and `prepare.json` alone does not establish the runner's manifest-resolved fixture. Without the override, the tool resolves `manifest.fixture` beside the set file, as the runner does for an unmoved bundle.

```sh
node scripts/hook-qualification/decode.mjs \
  --candidate MEASURED_CHECKOUT --workload MEASURED_WORKLOAD \
  HOST_A_SET=HOST_A_MEASUREMENT_FIXTURE HOST_B_SET=HOST_B_MEASUREMENT_FIXTURE > decode-timed-inputs.json
```

The schema-1 report records each timed input's original `cwd`, total and padded byte counts, and normalized `kind`, `cwd`, `identity`, `facts` and `private` fields. An invalid decoded field, such as the padded relative `scratchpadDir`, is retained explicitly. A normalization exception produces an error entry and a nonzero exit. Use the decoded objects as the expected-event evidence; do not recreate the padding in another script.

On each host, check its own manifests against its own frozen settings snapshot and hq checkout:

```sh
node scripts/hook-qualification/wiring.mjs \
  --hq HQ_CHECKOUT --snapshot FROZEN_SETTINGS HOST_MANIFEST_SET... > wiring-HOST.out
```

This verifies a nonempty manifest set, that the executing hostname equals each set's and manifest's recorded host, hq HEAD and the settings blob, the filtered live-to-index and index-to-HEAD diffs, snapshot and blob hooks-table identity, the installed package listing and subscriber config digests, and the relay entry's outer budget. It does not read or name the harness settings link, `git status` or a raw live-settings hash, and uses `GIT_OPTIONAL_LOCKS=0`. Run it read-only on the other host through the ordinary authorized SSH route. The settings-link `readlink -f` check, when required, is a separate operator command rather than part of this tool.

For the selection probe, use a private run directory for each side and mode. The `run` command writes the expected entries before starting the harness, replaces every command in the input settings' `hooks` table while preserving its event/group/matcher/timeout structure, and loads only that hook table into the scratch home. Plugin-provided hooks and non-hook settings are not part of this check. `live.mjs` supplies the shared private-home, stub-model and two-turn driver used by this probe and the other live qualification probes; callers provide the run label and arbitrary stub reply program (text, tool call or API error), not a selection `probe.json`, and may replace the default turns with a session program (a list of print turns, or one interactive session driven through bounded pane and payload waits). Do not add a selection-specific second driver.

```sh
umask 077
mkdir -p "$RUNS"
for SIDE in baseline candidate; do
  if [ "$SIDE" = baseline ]; then SETTINGS=$BASELINE_SETTINGS; else SETTINGS=$CANDIDATE_SETTINGS; fi
  for MODE in interactive print; do
    node scripts/hook-qualification/selection.mjs run \
      --settings "$SETTINGS" --output "$RUNS/$SIDE-$MODE" \
      --side "$SIDE" --mode "$MODE" --claude "$CLAUDE"
  done
done
node scripts/hook-qualification/selection.mjs verdict \
  "$RUNS/baseline-interactive" "$RUNS/baseline-print" \
  "$RUNS/candidate-interactive" "$RUNS/candidate-print"
node scripts/hook-qualification/selection.mjs map MANIFEST_SET \
  "$RUNS/baseline-MODE" "$RUNS/candidate-MODE" EVENT
```

Set `BASELINE_SETTINGS` and `CANDIDATE_SETTINGS` to the two frozen settings files; the loop chooses the appropriate one for each side. `CLAUDE` is the exact candidate binary; omit `--claude` to resolve `claude` on PATH. Every run starts one session and one prompt, then resumes it with another prompt, using a local stub model and an allowlisted environment with no real credential. Interactive mode uses a private tmux server and no live desktop windows. The normal applicable host-use approval is still required before launching the real harness; the tools and their fixture tests do not grant it. No metered API request is made.

The verdict compares each event's actual entry indices and raw recorder payloads with `expected-entries.json`: every SessionStart entry has one `source: startup` and one `source: resume` payload, and every Stop entry has one payload before and one after the resumed session starts. Current millisecond-plus-PID filenames are joined to their recorder invocation by event, index and PID; original nanosecond archive filenames are joined by their timestamp within that invocation's start/end (or start/timeout) window. A run must use one payload format throughout, and recorder log lines must carry valid structured indices, PIDs and timestamps. Malformed or duplicate filenames, PID-less current files, mixed formats, invalid log records, unexpected start or end indices, unmatched or extra payloads, post-end replacements and repeated-in-one-turn entries fail. All time windows use exact integer nanoseconds; archive mtimes do not affect the verdict. `map` validates a declared `candidateOnly` addition and reports it as running inside the candidate relay, since it adds no settings entry. It then checks every baseline and retained-candidate branch through the manifest's branch names (or an explicit branch `settingsEntry`), including one-to-many splits such as `claude-sessionstart.*`, checks native references in `replacementMap`, and requires retained candidate entries to keep the baseline command, matcher and timeout exactly.

For the timing variant, choose a sleep longer than a configured short timeout and shorter than the timeout values you need to show completing (8 s distinguishes the recorded 5 s `turn-pause` entry from the 600 s and default entries):

```sh
node scripts/hook-qualification/selection.mjs run \
  --settings BASELINE_SETTINGS --output "$RUNS/baseline-MODE-sleep8" \
  --side baseline --mode MODE --sleep 8 --claude "$CLAUDE"
node scripts/hook-qualification/selection.mjs verdict --sleep 8 "$RUNS/baseline-MODE-sleep8"
```

The timing verdict requires recorder starts and ends for longer/default entries on both turns, plus each turn's own harness debug log carrying the exact timeout diagnostic (for example `timed out after 5000ms`) for each short entry. Two diagnostics from one turn cannot stand in for the other turn. It exercises the short timeout exactly; longer/default entries establish only a lower bound, not their exact expiry. `null` and absent timeout fields both mean the harness default.

#### Routes with matchers and other events

The same commands cover the other Claude Code routes (`UserPromptSubmit`, `PreToolUse`, `Notification:idle_prompt`, `Notification:permission_prompt`, `StopFailure`, `SessionEnd`). A manifest's `event` is its relay route key. `wiring.mjs` resolves it to the native event and matcher: `Notification:idle_prompt` binds the one relay `hook` command under the native `Notification` event whose last argument is the route key and whose group matcher selects `idle_prompt`; a command filed under another matcher is refused. Other relay subcommands, such as the native `ask` hook under `PreToolUse`'s `AskUserQuestion` matcher, are never the binding. The report's `(info)` line names the bound event, matcher and hook timeout.

A route's **matcher cases** are those of its own binding, the route's relay `hook` entry, drawn from the expected entries of its native event: one case per literal alternative of a group matcher (`AskUserQuestion`, `startup`, `resume`), plus `other` for invocations no literal names when a wildcard group (`*`, empty or absent) exists, or the single case `all` when no group names a literal, keeping only the cases in which the binding's own group is selected. A route key naming a matcher (`Notification:idle_prompt`) has that one case. Invocations outside those cases are still checked for isolation but need not be shown. The matcher field per event is `source` (SessionStart), `reason` (SessionEnd), `notification_type` (Notification) and `tool_name` (PreToolUse, PostToolUse, PostToolUseFailure); any other event must use only wildcard matchers, and regular-expression matchers other than `a|b` alternatives are refused rather than interpreted.

Elicit every case with the `routes` program, once per side and mode, on the same binary at version V:

```sh
for SIDE in baseline candidate; do
  if [ "$SIDE" = baseline ]; then SETTINGS=$BASELINE_SETTINGS; else SETTINGS=$CANDIDATE_SETTINGS; fi
  for MODE in interactive print; do
    node scripts/hook-qualification/selection.mjs run --program routes \
      --settings "$SETTINGS" --output "$RUNS/$SIDE-$MODE-routes" \
      --side "$SIDE" --mode "$MODE" --claude "$CLAUDE"
  done
done
```

The interactive program runs one startup session in the private tmux server. It submits a prompt; the stub asks for `Bash` (`touch selection-probe-routes.txt`, a write, since Claude Code 2.1.335 runs a read-only command such as `true` without a permission dialog), and the driver waits for the permission dialog and the recorded `permission_prompt` payload, then approves. It waits up to 300 s for the recorded `idle_prompt` payload, submits a second prompt whose `AskUserQuestion` call it dismisses with Escape once the `PreToolUse` payload is recorded, submits a third prompt that the stub answers with HTTP 400 (`StopFailure`), and exits (`SessionEnd`). Every wait is bounded and leaves a pane snapshot on timeout. The print program runs one `-p` turn (prompt, denied `Bash`, answer) and resumes it for a turn whose `AskUserQuestion` call and 400 reply end it nonzero, which the program expects. Print mode shows no permission or idle prompt, so its Notification cases stay unshown; whether it shows `AskUserQuestion` is for the run to establish. `probe.json` records the side, mode and program, and `claude-version.txt` the binary's version. The same host-use approval as the default probe applies.

Judge each route per run, at the version and mode the row claims:

```sh
node scripts/hook-qualification/selection.mjs verdict --route ROUTE --version V --mode MODE "$RUNS/SIDE-MODE-routes"
node scripts/hook-qualification/selection.mjs map MANIFEST_SET "$RUNS/baseline-MODE-routes" "$RUNS/candidate-MODE-routes" ROUTE
```

The route verdict requires current-format payload filenames, pairs each recorder start with the one payload its own process wrote, and groups every invocation of the native event by the matcher value its payload carried. Each group must fire exactly the entries that value selects, the same number of times each, with no duplicate command among them: an entry fired for the other Notification matcher's invocation, or the ask hook fired for `Bash`, fails. Every case of the route must be shown at least once, the recorded version must equal `--version` and `probe.json`'s mode `--mode`. With `--sleep`, each entry whose timeout is below the sleep needs no end record and as many harness timeout diagnostics across `debug-*.log` as it fired. `map` reports each case separately (`ROUTE [case] baseline: ...`) and passes only when every case's selected baseline entries map onto the manifest's branches and back, and its candidate entries are the candidate relay plus the retained natives. Only the relay `hook` command whose last argument is the route key counts as `relay`; a relay hook for another route key appears as `relay-hook:KEY` and an `ask` hook as `relay-ask`, so a candidate file that files another route's command under this matcher fails. A `PreToolUse` manifest that timed the `Bash` case only therefore fails its `AskUserQuestion` case: the ask hook is selected there and no branch timed it, whatever the manifest's `unselectedEntries` note says.

Compare the recorded payloads with the timed inputs using the measured checkout:

```sh
node scripts/hook-qualification/decode.mjs --candidate MEASURED_CHECKOUT --workload MEASURED_WORKLOAD \
  --version V --mode MODE --live "$RUNS/baseline-MODE-routes" [--route ROUTE]... HOST_SET=HOST_MEASUREMENT_FIXTURE > decode-live-MODE.json
```

Each result gains `live`, one entry per run with its recorded version and mode, `versionOk` and `modeOk`, and per case the number of distinct payloads, `problems` and `notes`. Each payload is decoded with the route key and compared with the decoded timed input by decoded field and shape, not by value: a field relay decodes as present (valid or invalid) must be present in the timed input, a valid object or list must be covered by the timed one (an object key it lacks, a type change, or a list entry whose decoded shape no timed entry has is a problem), and scalars are compared by type only, so string lengths and values are ignored. A valid live scalar against an invalid timed one (the padded `scratchpadDir`) is a note, not a problem. A case with no payload is `case not shown`. The exit is nonzero on any problem, unshown case, version or mode mismatch or decode error; `--route` limits a run to the routes its mode can show.

Outputs and handoff: `wiring-HOST.out`, the per-route `verdict` and `map` outputs, `decode-timed-inputs.json` and `decode-live-MODE.json` per host are the evidence for the wiring and input conditions at V and M. The remeasurement's owner runs the live probes (after host-use approval), cites these outputs in the row's per-host support lines, and leaves latency `unknown` for any route and mode where a case is unshown or fails; a failed `AskUserQuestion` case leaves the `PreToolUse` row unsupported unless the remeasurement times the ask hook.

Payload size and list lengths are benchmark parameters: a passed row qualifies the binding's transport cost as timed on the benchmark, and install enforces no payload limit. The row keeps the measured hosts' `evidence` lines and adds the expected decoded event, the candidate digest and one line per host naming its recorded version and mode and how each condition was established. Those per-host support lines must not use the `host=` token: install reads every `host=` line as a measured result and requires its `outerMs=`. If any condition fails or cannot be established for either host, latency stays `unknown` with an open owner until both hosts are remeasured. Never support one host and remeasure the other. Support covers latency only: every column that needs a live probe still needs one at the exact version and mode.

## Live native probes

Fixture results never fill `liveDelivery`, `retryFlag`, `outerFailure` or a native context limit. Those columns need a live probe on the exact harness version and session mode, recorded with that version, mode, platform, the tested relay commit and the source (the run's verdict, or the harness's own record). Every probe installs relay only into a scratch configuration pointed at a scratch relay state directory, never the host's live hooks. A probe that cannot be run, or whose result is unclear, leaves its column `unknown` with an open owner; it is never inferred from a fixture.

### Agent-driven probes (Claude Code, Codex)

`scripts/hook-qualification/probes/cli.mjs` runs the Claude Code and Codex probes with no user step, so they can be repeated at every harness version. Each run starts a real interactive session of the installed harness in a private tmux server, with a scratch home, an environment built key by key with no credential, and a loopback stand-in for the model service: `stub-model.mjs` (Anthropic Messages) for Claude Code, `tools/codex-question/provider.mjs` (Responses) for Codex. It writes relay's own installer bindings (`planHooks` from the relay checkout under test) and a schema-3 subscriber file naming `probes/subscriber.mjs`. Codex loads that scratch `hooks.json` with `--dangerously-bypass-hook-trust`, which applies to that invocation only and persists no trust. No model charge is incurred and no host hook, setting, `PATH` entry or service changes. The runner refuses to start unless only the loopback interface is visible, so run it in an unshared network namespace:

```sh
umask 077
for HARNESS in claude-code codex; do
  for PROBE in delivery stop-retry outer-timeout outer-kill schedule; do
    bwrap --dev-bind / / --unshare-net --die-with-parent \
      node scripts/hook-qualification/probes/cli.mjs run --harness "$HARNESS" --probe "$PROBE" \
        --output "$RUNS/$HARNESS-$PROBE" --relay "$RELAY_CHECKOUT"
  done
done
bwrap --dev-bind / / --unshare-net --die-with-parent \
  node scripts/hook-qualification/probes/cli.mjs run --harness codex --probe context-bytes \
    --output "$RUNS/codex-context-bytes" --relay "$RELAY_CHECKOUT"
node scripts/hook-qualification/probes/cli.mjs verdict "$RUNS"/*
```

`--relay` names the relay checkout under test (default: this one) and `--harness-bin` an exact harness binary (default: the one on `PATH`). Each run directory is new and private (`probe.json` with the harness version, the relay commit and the probe tool's commit, the subscriber config, request bodies, subscriber envelopes, native payloads, pane snapshots, process lifetimes, kills, survivors and `relay reap` output) and holds raw transcript material: keep it in task scratch, never in the repository. `verdict.json` and the printed verdict name each check. A run fails when the relay runtime files (`bin`, `src`, `package.json`) have uncommitted changes, when a probe subscriber, relay hook process or model stand-in of the run survives the session, or when `relay reap` reports a `CLEANUP_INCIDENT`. The harness itself is ended by stopping its private tmux server and is not part of the survivor check. Interactive runs alone are covered; print-mode runs are not automated here.

| Probe | What it drives | What the verdict checks |
| --- | --- | --- |
| `delivery` | A 10,000-character notice on every SessionStart and UserPromptSubmit, guards that deny a marked prompt and a marked Bash command, and one observer on every installer kind. The session approves one tool call, ends a turn, sends the blocked prompt and, for Codex, spawns a subagent; Claude Code also waits for the idle notification and fails one request. | Each context reached a model request intact (its length is the delivered `contextLimit` evidence); the blocked prompt reached no request; the allowed command ran, the denied one did not, and the deny reason reached the model; every expected kind reached the observer. |
| `stop-retry` | A Stop guard (and on Codex a SubagentStop guard) whose command is missing, so relay refuses the first stop (`EXECUTABLE_NOT_FOUND`), beside a native recorder. | The native payloads show `stop_hook_active` false then true for each turn, the refusal reached the next model request, and the session ended with no loop. SubagentStop is proved by its own entry, never by Stop's. |
| `outer-timeout` | A hanging subscriber (30 s, `timeoutMs` 15000) on every route, with every relay entry's harness `timeout` lowered to 3 s. | Every route dispatched; the harness behaviour on the unreplied hook (whether the guarded tool call ran); no subscriber lived past the bound; nothing survived and reap reported no incident. |
| `outer-kill` | The same subscribers; a watcher sends `SIGTERM` to every relay hook process of the run once it is 1 s old. | As `outer-timeout`, plus the kills delivered. |
| `context-bytes` (Codex) | A 10,000-character SessionStart notice and a 5,000-character UserPromptSubmit notice in a two-byte script. | Whether each context reached the model intact or as the harness's preview naming a saved file; Codex counts context in UTF-8 bytes, so this bounds the native `contextLimit` for non-ASCII text. |
| `schedule` | Two native hooks per event, each sleeping 2 s and logging its start and end, with no relay entry. | Whether the harness runs matching hooks in parallel or serially (the judge's `schedules` kind), per dispatch and event. |

The outer-failure result is the behaviour observed, not relay's fallback. A failed containment check is a finding against the route, recorded with its owner; do not rerun until it passes.

### Manual probes

These remain ordinary human-driven interactive sessions under the host-use grant that applies at the time.

1. **agy injectSteps.** With the agy settings generator's SessionStart and PreInvocation routes and a notice marker, start a session and confirm the marker arrives as an injected system message; then run a second turn and confirm it is not repeated where the route should deliver once.
2. **agy multi-turn reset and wake.** Over several turns, with relay's agy Stop route installed through the generator, confirm `fullyIdle` and `executionNum` transitions reach relay's registry row as the native fields say, and that a wake after idle resumes the same conversation's row rather than creating another.
3. **Claude task provenance (Claude Code).** Launch from an empty scratch project with no ancestor `.claude` settings and no managed settings: `claude --setting-sources project,local --settings "$SCRATCH_SETTINGS"`, where the scratch settings hold only relay's SessionStart and PostModelSwitch routes (`node <checkout>/bin/relay.js hook --harness claude-code --subscribers <0600 file in a 0700 dir> <EVENT>`, with `RELAY_STATE_DIR` set to a private 0700 directory). Unset `TASKS_AGENT` and `TASKS_MODEL` in the launching shell. `/hooks` lists only user, project, local and plugin hooks, so it shows `0 with hooks` here: that proves no other provenance writer (such as ops `claude-provenance`) is loaded, while the private registry entry for the session proves relay's SessionStart route ran. Then run `printf '%s|%s|%s\n' "$TASKS_AGENT" "$TASKS_MODEL" "$CLAUDE_CODE_SESSION_ID"`, switch with `/model`, and run it again. Passed when the first shows `claude-code/<startup model>`, the second the new model with the same session ID, the session's env file (`~/.claude/session-env/<session>/sessionstart-hook-*.sh`) holds exactly one relay reader stanza and was not rewritten by the switch, and the scratchpad `tasks-model` (mode 0600) holds the new model. `CLAUDE_ENV_FILE` is visible to hooks, not to Bash commands. Observed on Claude Code 2.1.325, Linux, relay `8a46457a`.

Record each probe's outcome on the HookQualification row it proves, citing the transcript or record, and keep the raw transcript out of the repository.

## Addressed delivery pilot

Run the sandbox preflight before the live-contact and host-window request. It
checks a restricted mount view, private process namespace, allowlisted
environment, private terminal and loopback handshake. It does not invoke a
harness. Use an existing private evidence parent and a fresh directory for
each authorized case. Run from the clean pinned Relay checkout.

```sh
"$NODE" scripts/hook-qualification/probes/addressed-sandbox.mjs preflight
"$NODE" scripts/hook-qualification/probes/addressed-sandbox.mjs run \
  --revision "$RELAY_COMMIT" --claude "$CLAUDE" \
  --output "$EVIDENCE_PARENT/pilot-1" --case delivery
```

The sandbox makes only the pinned source, selected binaries and runtime
libraries, a small fixture user database, and the evidence directory
available. It supplies its own proc and temporary directories and clears
the environment before launch. The harness and its isolated home cannot
see the host's Claude managed settings. The stub only listens on loopback.
The private Claude settings start in Manual permission mode and approve
the exact Bash commands scripted for that session's fixture. The loopback
stub has no server-side action reviewer for Auto mode. Results apply to
the recorded permission mode. The outer limit is 180 seconds including
forced cleanup.

The `delivery` case starts two interactive Claude Code sessions in private
tmux servers with disposable service state. The recipient pauses inside
unrelated work. The sender posts a revision-pinned question, then the
recipient resumes its existing turn. The verifier ties the first Stop's
reply to the immediately ensuing model request from the same incarnation
and its next native retry. It also checks explicit receipt, attributed
answer and replay of one sender consumption after discarding its first
output and restarting the service.

Run the remaining cases individually in fresh directories after establishing
pilot cost and the applicable authorization. `trace-lost` exercises receipt
with an unobservable first Stop. `competing-guard` leaves the first request
unreceived under the mandatory denial before it is answered in a later
ordinary turn. `service-absent`, `service-late`, and `subscriber-overrun` check
optional abstention and pending persistence. `sender-restart` binds a resumed
sender to a new process and verifies local recovery of the old requests.
`recipient-cancel`, `recipient-idle` and `recipient-death` record the
corresponding no-boundary dispositions.

Each case records candidate identity, harness version, platform, configuration
digest, outer budget, and the evidence it observed. A failed or interrupted
run retains a partial verdict and cleanup timing when the child can finalize.
A sandbox exit before finalization writes a launch-failure record. Keep the
redacted evidence and use the measured dominant phase including cleanup to
size the next run. The small pilot composition cannot qualify the installed
HQ donor composition, a production rollback, two-host latency, or an idle wake.

### Donor composition proof

The donor cases run the same two-session flows with hq's full Claude Code
Stop composition instead of the one-guard fixture. That composition is the
familiar observer, the Tasks claim guard, harness-state-refresh and the
addressed guard, rendered by hq's `scripts/addressed-stop-candidate.py`. The
real owner commands run at the deployed 600,000 ms Stop binding, and the sandbox
keeps its own wall limit. Prepare a bundle once from clean checkouts:

```sh
node scripts/hook-qualification/probes/donor-bundle.mjs prepare \
  --relay "$RELAY_CHECKOUT" --renderer "$HQ_RENDERER_CHECKOUT" --refresh "$HQ_CHECKOUT" \
  --familiar "$FAMILIAR_CHECKOUT" --tasks "$TASKS_BINARY" --claude "$CLAUDE" \
  --output "$BUNDLE"
node scripts/hook-qualification/probes/donor-bundle.mjs check "$BUNDLE"
"$NODE" scripts/hook-qualification/probes/addressed-sandbox.mjs preflight --donor "$BUNDLE"
```

`prepare` runs only `--version` on the binaries and the renderer itself; it
never launches an owner hook. It pins:

- the candidate commit;
- the driver Node and the owner Node (`/usr/bin/node`, which familiar's
  `env node` resolves);
- the Claude Code binary;
- the renderer checkout and its three input files;
- the `tasks` binary and its version;
- the familiar checkout, its launcher and its installed dependency lock;
- the hq checkout whose `.githooks/harness-state-refresh` runs.

It refuses uncommitted inputs, and a render whose Claude Code Stop
subscribers are not exactly those four. The owner commands must be named as
the sandbox binds them, and the composition must admit at 600,000 ms. The
config is rendered with `/owners` as the owner home and
`/evidence/run/bin` as the candidate launcher directory. The bundle also
holds a private hq clone at the refresh commit, set up by that commit's own
`just setup`, which writes only inside the clone. Its manifest records the config digest and
a digest of that fixture state.

`check`, and every sandbox donor launch, observe each pinned input again and
refuse the first difference: a missing input, a newer build or commit, edited
dependencies, an edited config or changed fixture state. A refused `run`
writes `launch-refused.json` in its new evidence directory and starts
nothing. Inside the sandbox the `tasks` binary and the familiar checkout are
read-only under `/owners`, the config is read-only, and
`/owners/.local/bin/harness-state-refresh` resolves into the case's own copy
of the hq clone. The donor preflight verifies each of these, and that the
host's familiar checkout is not visible. The Tasks binary uses a write-access
check so an executing copy of its inode cannot mask the mount's write status.
A successful write probe reports its path and stops the run. An unexpected filesystem error reports the
probe path and errno and also stops the run.

```sh
"$NODE" scripts/hook-qualification/probes/addressed-sandbox.mjs run \
  --revision "$RELAY_COMMIT" --claude "$CLAUDE" --donor "$BUNDLE" --wall SECONDS \
  --output "$EVIDENCE_PARENT/donor-delivery-1" --case donor-delivery
```

`donor-delivery` runs the delivery flow with no mandatory claim hold. In `donor-competing`, the recipient's own Bash
starts a task in a fixture Tasks project registered only in its private home.
The real claim guard's denial must name that task, and the addressed request
must stay pending and unreceived. The recipient then parks the task, and
delivery follows on a later ordinary turn. Run the same flow with the three
fault cases `donor-competing-service-absent`, `donor-competing-service-late`
and `donor-competing-subscriber-overrun`. The first Stop must return the
real claim reason to Claude's next model request and finish with exactly
the addressed fault diagnostic. The durable question must retain its
submission sequence and have empty attempt and receipt fields. With the
fault removed and the task parked, the later ordinary Stop must deliver
the same question, record receipt and save its pinned answer. Every other
Stop must have an empty diagnostics list. `donor-interrupted` holds after a
durable submission and emits `interrupt-ready.json`. Use the sandbox wall to
interrupt the hold. Verify the marker, partial verdict or launch-failure
record, and cleanup before counting it as recovery evidence.
The trace drops only the refusal reason that
relay also writes to stderr on a blocked Stop. Before each session starts, its
private home gets Familiar's own setup, as an installed Familiar has it: `familiar
scheme set dark` and the pinned checkout's fixture theme, active. Without that
setup the observer records attention and then fails its visual pass before
writing a session row. Only the wired Stop carries the 600 s binding; the other
native events keep the pilot's 20 s, inside relay's SessionEnd limit.
Familiar must also have recorded
the recipient as an owned Claude Code session in its private state, and
harness-state-refresh must have left its `local/harness-state.lock` record in the
case's hq clone. In `donor-delivery` the recipient's retry Stop finishes before
the service restarts, so its addressed guard never meets a stopped service.
Every donor competing case ends its sessions only after the recipient's retry
Stop that follows the later delivery has finished, so cleanup never interrupts
an owner command mid-hook. A native run
needs the applicable host-use grant. The refresh policy and the claim guard's
own decisions keep their owner replay evidence: hq's donor policy equivalence
and the Tasks hook replay.
