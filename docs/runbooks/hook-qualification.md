# Hook route qualification

Type: operator guide; document types 1.

How to produce the two kinds of evidence a HookQualification record holds ([adapters.md](../adapters.md#route-qualification)):

- **Build results**, measured at release time: a build route's transport latency, failure and cleanup evidence, keyed by relay commit, composition digest and platform. Measure once per relay release or subscriber composition change, on one host per platform. A new harness version never needs a remeasurement: the harness version and session mode a host had installed are recorded as context, not exercised.
- **Contract observations**, recorded by the [contract probe](#contract-probe): what one installed harness version does with relay's hooks in one session mode. The probe runs unattended when a new harness version is detected, and on request.

The latency runner and judge launch only local synthetic processes: no model, harness session or network request, and no host settings change. The results are **transport evidence**: fixture programs stand in for policy commands, so a policy route's own cost is replayed by its owner before that policy's cutover. The frozen workload and Binding bounds are `scripts/hook-qualification/workload.json` (`qualification`); changing a bound needs a reviewed plan amendment before any remeasurement.

## Inputs

1. **Fixture programs.** `node scripts/hook-qualification/run.mjs --prepare --output DIR` writes `DIR/fixture/bin` (guard, notice, observer, native reader, the timeout program with a grandchild, and `relay`, the addressed guard's stand-in) and `DIR/fixture/programs.json`, which records each program's digest and the digest of the work it does apart from its reply encoding. Write subscriber configs under `DIR/fixture/config` (0600 files in a 0700 directory) naming those programs: a schema-3 **template** for the candidate and for a deployed relay that reads schema 3; for a deployed relay that reads an earlier schema, a plain config in that schema.

   A template's `searchPath` names `@WORK@/bin` (the route's own directory, which holds the timeout program), `@FIXTURE@/bin` and the system directories, for example `["@WORK@/bin", "@FIXTURE@/bin", "/usr/bin", "/bin"]`. A placeholder is accepted only as exactly one of those two entries, so one template and one digest serve every host. The runner writes each host's copy with absolute paths, loads it with the candidate's own loader and records both digests (`candidate.configSha256` for the template, `candidate.measuredConfigSha256` for the copy). Before any sample it resolves every subscriber of the measured, empty, speculative and failure configs with the candidate's own resolver, and refuses the run (`candidate subscriber NAME selects PATH, not the prepared program`) unless each selects the prepared program with its recorded digest; the missing-command subscriber alone must select none. What it credits is the program selected (`candidate.selected`), not a name on `PATH`: the candidate relay's own hook runs with a `PATH` that holds no fixture program. The baseline and the native branches the candidate keeps run with the controlled `PATH`.

   This runner measures schema-3 candidates only; measure an earlier relay with the scripts of a commit that reads its schema. A deployed template is rendered into the route's own directory in the same way, and loaded and resolved with the deployed package's own exports: the run refuses unless every deployed subscriber selects the prepared program (`deployed subscriber NAME selects PATH, not the prepared program`), and records the rendered copy's digest and the programs selected under `deployedConfig`. A deployed relay that reads schema 2 finds its programs on the controlled `PATH`.
2. **A manifest set per host** (`{schema: 1, host, manifests: [...]}`), one frozen manifest per route in `scripts/hook-qualification/baseline.mjs`'s shape plus:
   - `inventory.relayedEvents`: the events the host's deployed settings already run through relay, read from the active settings file. An event listed there is measured against `deployed-relay-plus-native`; any other against `native-only`. When a route relays only some literal matcher cases (such as Claude Code `SessionStart` relaying `startup` and `resume` while `clear` had no relay line), also record `inventory.relayedCases` (for example `{"SessionStart": ["startup", "resume"]}`): the baseline kind is then decided per case while `relayedEvents` remains truthful across the whole event.
   - `fixture` (the fixture directory, relative to the set file), `candidate.config` (the template) and its `candidate.configSha256`, `payload` (the native payload object) and optional `padField` (the path of a string field padded to the declared input size).
   - for a deployed baseline: `deployed.config` (the fixture config the deployed relay runs), `deployed.fileList` (the frozen `sha256  path` list of the deployed package's `package.json`, `bin/` and `src/`, whose sha256 is `deployed.packageSha256`) and `deployed.outerMs`.
   - branch `argv` may use `@NODE@`, `@DEPLOYED@`, `@FIXTURE@`, `@CONFIG@` and `@CANDIDATE@`; the deployed branch must run exactly `@NODE@ @DEPLOYED@ hook --harness HARNESS --outer-ms N --subscribers @CONFIG@/FILE EVENT`, with `deployed.outerMs` and `deployed.config`, and a set where it does not is refused, since the runner credits the work of the config the manifest names; a native branch names its fixture program in `fixture` and says whether the cutover replaces it (`migrates`). A branch with `migrates: false` runs unchanged once on both sides.
   - `noSubscriber.candidate` (and `noSubscriber.deployed` for a deployed baseline): empty configs for the required no-subscriber diagnostic.
   - optional `candidateOnly`, on a manifest with a `deployed-relay-plus-native` baseline only: `"candidate:addressed-delivery"` on a Claude Code `Stop` route (see [Candidate-only addressed guard](#candidate-only-addressed-guard)), or `"candidate:addressed-context"` on a Claude Code or Codex `PreToolUse` route (see [Candidate-only mid-turn notices](#candidate-only-mid-turn-notices)).
   - optional `case`: the one literal [matcher case](#routes-with-matchers-and-other-events) the manifest times, such as `"AskUserQuestion"` on Claude Code `PreToolUse` or `"clear"` on Claude Code `SessionStart`. Its payload must be of that case. A route may have one manifest naming no case, which times every other case, and one for each case named; each is measured and judged on its own.
   - optional `candidateNotices: ["candidate:NAME", ...]`: new notice policy the deployed route has no counterpart for, such as notices a cutover adds to an event or source that never ran them natively. Each named subscriber must be a `notice` in the candidate config that no deployed configuration runs (the freezer also checks the live one), and when `replacementMap` is nonempty must not be the first candidate subscriber, which the failure probes replace. The replacement map pairs every other invocation and credits none of them, so each runs once in every candidate sample, doing the standard fixture work, and its cost is charged to the candidate under the unchanged gates. The result records each one's selected program under `notices`, and the judge requires that every result names the same programs.
   - optional `candidateObservers: ["candidate:NAME", ...]`: new observer subscribers with no deployed counterpart (such as `candidate:familiar` on Claude Code `SessionStart` `clear`), checked and charged to the candidate in the same way as `candidateNotices` (`role: "observer"`, recorded under `observers`). On a `native-only` manifest where no baseline branch migrates (`migrates: false` on every branch), `replacementMap` may be `[]` when `candidateObservers` and/or `candidateNotices` account for every candidate subscriber; the failure probes then target the first candidate subscriber.
   - optional `candidateBranches`: new native commands added on the candidate side only (such as `tasks notices --pretty` widened onto `clear`), each a `{name, role: "native", fixture, argv, settingsEntry?}` branch that runs once per candidate sample (never on the baseline), verified against the standard fixture work and recorded under `candidateBranches`. In `selection.mjs map`, a retained native entry keeps its exact command and timeout and may widen its matcher only into literal cases covered by the route's binding (where each new case accounts for it in `candidateBranches`).

   Each host freezes its own manifest from its own deployment; never reuse another host's manifest or deployed identity.

   `scripts/hook-qualification/claude-code-payloads.json` holds a native payload and optional `padField` for every Claude Code installer route, and for the `clear` and `AskUserQuestion` cases a manifest times on their own. Build a manifest's `payload`, `padField` and `case` from its entry. The values are synthetic, so every host may use them. The file is a schema-1 manifest set with the same few fields as `codex-decode-inputs.json` ([Codex decode-only timed inputs](#codex-decode-only-timed-inputs)), so `decode.mjs` and the contract probe also read it as it stands, while `run.mjs` refuses it.

### List what a binding still needs

Before measuring or probing anything, ask what a set of bindings lacks. `gaps.mjs` answers with every gap of every route, by the rules that admit a binding ([adapters.md](../adapters.md#route-qualification)):

```sh
node scripts/hook-qualification/gaps.mjs < REQUEST.json > REPORT.json
```

The request names one harness, platform and version, the qualification record's text (`record`), the shared observations file or `null` (`observations`), and `bindings`: each with its `event`, `matcher` (`null` for none), the `relayCommit` and `configDigest` it runs, and its `routes` (at least one, each with the binding's `event`, a `role` and `outerMs`). The report repeats each binding with, per session mode (`interactive` and `print`) and route, its `gaps`, the matcher `cases` its evidence covers and any `warnings`. `probe` is `null` when the contract probe can run the binding, and otherwise says why it cannot. As admission does, it also reads this host's contract store. It exits 0 with a report, gaps included, and 1 with an error on stderr. It runs no harness, measures nothing and admits nothing: installation still decides through its own check.

### Freeze a Claude Code Stop or SessionStart manifest

Prepare the fixture programs with `run.mjs --prepare` and keep the route inputs together in a private scratch directory. Use a schema-1 set containing one route template. Keep its session mode, schedule evidence, payload, branch definitions, replacement map, candidate config digest and no-subscriber config names. The template uses `fixture: "fixture"` and includes a `deployed-relay` branch. Put the normalized candidate template and both sides' empty configs beside the route template, along with `deployed-stop.json` or `deployed-sessionstart.json`, which substitutes fixture commands for the selected deployed subscribers. Each side's files use its own relay's schema, so the two empty configs differ when the schemas do. Keep the original config bytes for each input so the candidate digest matches.

From the measurement host, give the freezer a saved snapshot of the active settings and either of these settings records.

- `--settings-identity FILE` reuses a frozen `settings` record with `repository: "hq"`, `commit`, `path` (relative to hq), `blob` and `liveSha256`. An optional `from` names the earlier capture. The freezer checks the snapshot digest and that the hq file at that path has the snapshot's `hooks` table; other settings, such as a model's effort level, may differ. It records hq HEAD and the path's blob as context, not as preconditions. It reads the saved snapshot directly.
- `--settings-source FILE` uses an operator capture. If the host's settings are unavailable over SSH, its operator saves the active settings bytes and a separate text file containing the resolved absolute source path within their hq checkout. The freezer checks that the source maps to a committed path whose `hooks` table equals the snapshot's, and records the snapshot digest and, as context, the checkout's commit and blob. Use the snapshot and source from the same capture.

```sh
node scripts/hook-qualification/run.mjs --prepare --output PREPARED
node scripts/hook-qualification/freeze.mjs \
  --snapshot CAPTURE --settings-identity IDENTITY --hq HQ_CHECKOUT \
  --version HARNESS_VERSION --template ROUTE_TEMPLATE \
  --fixture PREPARED/fixture --output NEW_BUNDLE
```

Use `stop-manifest.json` or `sessionstart-manifest.json` in the new bundle as the pilot's manifest set. The freezer prints its SHA-256 and keeps the deployed package, raw config and package hash list beside it. The deployed configuration and the deployed fixture configs are validated and matched by that captured package's own exports, the candidate's by this checkout's, so the two sides may read different subscriber schemas; a template on either side is rendered with stand-in directories for that check. The template files in the bundle are kept byte for byte. The bundle is local to the capture host, with fixture configs written as 0600 in a 0700 directory. Use a new bundle directory for each capture.

The route map uses the observed handler order and refuses a changed matcher, command shape or composition. Stop maps hq's Donor-2 composition: one deployed relay entry, which runs familiar, the Tasks claim guard and harness-state-refresh, beside the native `turn-pause` entry. For SessionStart, one `claude-sessionstart` handler maps to the halt, stale-lore and index-repair fixture branches in that order. They run in parallel under the existing qualification schedule, preserving the conservative baseline from the SessionStart timing proof. Extend the map and supply a matching template and configs when adding a route or changing its native composition. The manual manifest format above also supports routes outside this map.

### Candidate-only addressed guard

The addressed Stop guard is new policy with no counterpart in the deployed route, so equal-work pairing cannot account for it. A Stop manifest declares it with `candidateOnly: "candidate:addressed-delivery"`. Its replacement map still pairs every other invocation one-to-one, and no entry may also credit the addition. The candidate template carries the guard as relay validates it: `addressed-delivery`, purpose `addressed-delivery`, role `guard`, the exact argv `relay addressed stop` or `relay addressed stop --include-notices`, Claude Code `Stop` only, and after every other matching Stop guard. The prepared `relay` stand-in accepts exactly those two forms, does the guard fixture's work and writes one note starting `addressed-delivery`.

The freezer and runner refuse the declaration when the candidate config lacks that exact guard, when another matching Stop guard follows it, when any deployed configuration already runs `relay addressed` or the addressed purpose, when the guard is the first candidate subscriber (the failure probes replace that one, and must replace a retained subscriber), or when the candidate does not select the prepared `relay` program. Each warm, cold and concurrent sample of such a route records `addressedInvocations`: a candidate sample is healthy only with exactly one, and a baseline sample only with none. The result adds an `addition` record (invocation, subscriber, selected program path, program and work digests). The judge requires that record in every result, the stand-in's work digest, identical addition metadata across hosts and runtimes, and the per-sample counts. The deltas and absolute bounds are unchanged, so the guard's overhead is charged to the candidate. A manifest without the declaration is judged exactly as before.

The historical owner stand-ins keep their 1,000 ms fixture limits, and the addressed stand-in uses 750 ms, so the candidate admits at the 20 s measurement budget. That admission is transport evidence only. The full donor's real owner commands need 23,000 ms of subscriber admission and are qualified natively at the deployed 600,000 ms Stop binding.

### Candidate-only mid-turn notices

The mid-turn notice guard (`addressed-context`, exactly `relay addressed context`, purpose `addressed-delivery`, role `guard`, one harness, `PreToolUse` only, `privateFields: []`) is run by dispatch itself, which starts no process for it. A stand-in program could not show it ran, so the evidence is the notice in the hook's own reply. The same refusals apply as for the Stop guard, except that another guard may follow it.

For such a route the runner opens a real notice service from the candidate checkout in the timed call's state directory, in the runner's own process, and submits each notice outside the timed interval. Every warm and cold candidate call gets one fresh notice, and is healthy only when its reply carries that notice; each concurrent batch shares one, which exactly one of its calls must present. Each candidate sample records `presented`, the number of its notices its reply carried. Every other call of a batch must say that nothing was left to present (`ADDRESSED_DELIVERY_SKIPPED` with `empty`, or `ADDRESSED_DELIVERY_FAILED` with `NOT_RESERVED`); silence, any other diagnostic, or either of these on a warm or cold call fails the route. The failure and no-subscriber conditions run without a service. The result's `addition` record says `inDispatch: true` and no fixture work is credited to the guard. The bounds are unchanged, so the presentation's cost is charged to the candidate.

A service socket's path is limited to 107 bytes, so these routes reach their state directory through a short symbolic link under the system temporary directory, which the runner removes when the route ends, killed or not.

### Quick latency check of the notice presenter

`scripts/notice-fast-path.js` times warm Claude Code `PreToolUse` hooks end to end, from the spawn of the hook's shell to its exit, with no manifest to freeze. It is the only measurement that times the presenter with nothing pending, or with the service stopped, as a case of its own; the runner above gives every warm and cold candidate call a notice. Use it while changing dispatch, the presenter or the service client. Its result is not route evidence: qualify a route with the runner and judge.

```sh
node scripts/notice-fast-path.js --baseline RELAY_JS|native [--samples N] [--warmup N] [--output FILE]
```

`--baseline` is required: the absolute path of the deployed relay's `bin/relay.js` when the host already relays the event, or `native` for a hook shell with no relay. The defaults are 50 timed samples after 5 warmup samples per configuration. `--output` also writes the report as JSON.

The configurations run in order: `baseline`; `relay` (no presenter configured); `empty` (presenter, nothing pending); `pending` (presenter, one fresh notice per sample); and `unavailable` (presenter, service stopped). The last three are judged `within` or `over` by their p95 difference from `baseline`, against the 100 ms warm serial bound in [adapters.md](../adapters.md#route-qualification). The command exits 0 with either verdict, so read the table; it exits 2 when a sample fails or a `pending` sample does not present its notice.

It runs on Linux only, launches no harness, model or network request, and keeps its state in a temporary directory that it removes on exit. Retire the script, its test and this section when `scripts/hook-qualification/run.mjs` measures the empty and unavailable cases.

### Freeze the agy SessionStart and Stop manifests

agy's two routes are frozen together, into one bundle, from hq's rendered agy hooks file and the subscriber composition hq renders for the cutover. hq's agy file is tracked by its own Git repository (hq's `local` repository, a separate Git top level), so the settings identity comes from `--settings-root`, that repository's top level, and `--settings-path`, the file's path inside it, instead of `--hq` and a settings record. The freezer requires the root to be the top level of its own repository, the path to be relative with no `..`, the file's real path to lie inside the root, and its committed entry at HEAD to be a regular-file blob. It reads the one group the file holds, refuses a file with zero or several groups, and requires the live file's event tables to equal the snapshot's. Each manifest records `settings.repository: "hq-local"` with that repository's commit and blob, the path and the snapshot's digest.

```sh
node scripts/hook-qualification/run.mjs --prepare --output PREPARED
node scripts/hook-qualification/freeze.mjs --harness agy \
  --snapshot CAPTURE --settings-root HQ_LOCAL_CHECKOUT --settings-path harnesses/agy/hooks.json \
  --composition RENDERED_SUBSCRIBERS --template AGY_TEMPLATE_SET \
  --version AGY_VERSION --fixture PREPARED/fixture --output NEW_BUNDLE
```

Every option shown is required, and `--hq`, `--settings-identity` and `--settings-source` are refused with `--harness agy`.

- `--composition` is the complete subscriber file hq renders and deploys, after hq expands the home directory. The SHA-256 of its full bytes is the build entry's `configDigest`, and the bundle keeps the bytes as `composition.json`.
- `--template` is a schema-1 set with one SessionStart and one Stop manifest, each with `harness: "agy"`, `mode: "interactive"`, `baselineKind: "deployed-relay-plus-native"` and `fixture: "fixture"`, and no `candidate` key, since the freezer derives it. Both carry the same `schedule.kind`, `parallel` or `serial`, as the agy `schedule` probe observed it; a different kind per event is refused and needs its own scheduling task. Each manifest's `payload` and `padField` must equal those in `scripts/hook-qualification/agy-route-templates.json`, so the input the contract run decoded is the input measured. The deployed fixture configs (`deployed-sessionstart.json`, `deployed-stop.json`) and both sides' empty configs sit beside the template, as for Claude Code.

The route map reads each event's entries in file order and accepts only bare `{type, command, timeout}` entries. On SessionStart the deployed relay line becomes `deployed-relay`, and hq's bridge line (`agy-hook`) must delegate exactly `lore hook profile-notice` and `mindful notice session-start`, which become the migrating branches `lore` and `mindful`; a retained `healing` branch precedes them only when the template lists it. On Stop the bridge's `--guard` must be exactly `tasks hook claim-guard`, the migrating branch `claim-guard`, and the native `harness-state-refresh` line, with no arguments, is retained (`migrates: false`). The bridge line is read in either form hq renders: `agy-hook` alone, or `/usr/bin/python3 …/agy-hook` with `--search-path`, a colon-separated list of absolute directories; a line with only one of those two parts is refused. The bridge's `--runtime`, interpreter and search path are recorded under `bridge` as context (`null` where the line has none), since the measured branch runs a fixture program. The freezer refuses a changed relay, bridge or native line, a retained branch the composition also runs as a subscriber, a deployed native line the template omits, and a replacement map that does not pair each bridge branch with the candidate subscriber running the same command. These values match hq's deployed agy file and the replacement composition hq's cutover design names.

From the composition the freezer derives one candidate fixture template per event, `fixture/config/candidate-sessionstart.json` and `candidate-stop.json`: exactly the subscribers that select that event, in the file's order, each with its role's fixture program as `argv`, a `timeoutMs` of 1000 and the standard placeholder `searchPath`. It checks each against the composition, and each manifest records `candidate.configSha256`, the template's hash, and `candidate.sourceConfigSha256`, the composition digest. The freezer prints the SHA-256 of `NEW_BUNDLE/agy-manifest.json`, the pilot's manifest set, which holds both manifests and names `composition.json` and its digest. The bundle also keeps `settings-snapshot.json`, the deployed package (`deployed-relay/`), `deployed-files.sha256`, `deployed-subscribers.json` and the fixture.

## Pilot, then measure

Run every command from a checkout at the candidate commit, once with Node 22 and once with the development runtime. **Scripts-only exception:** when a measurement needs qualification script updates that touch only `scripts/hook-qualification/` and `docs/` (no change to `bin/`, `src/`, or `package.json`), invoke `run.mjs` and `judge.mjs` from the checkout holding those scripts while passing `--candidate` pointed at a clean checkout of the release commit being measured (for example `v0.16.0`), so the recorded `candidate.commit` and measured runtime remain that release commit without cutting a new relay release. For six-subscriber Claude Code `SessionStart` routes (including `clear`), pass a frozen copy made from the current `scripts/hook-qualification/workload.json` (preserving its `qualification.contention` block; `run.mjs` refuses workloads lacking `qualification.contention` at startup in both `--pilot` and `--measure` with exit `2`) with `qualification.outerMs` set to `30000` and every latency bound unchanged ([adapters.md](../adapters.md#route-qualification)):

```sh
node scripts/hook-qualification/run.mjs --candidate CHECKOUT --baseline-manifest SET --workload scripts/hook-qualification/workload.json --output OUT --pilot
node scripts/hook-qualification/run.mjs --candidate CHECKOUT --baseline-manifest SET --workload scripts/hook-qualification/workload.json --output OUT --measure
```

`--pilot` runs one case of every condition (supervisor alone, warm, fresh-process cold, missing first command, timeout with grandchild, a concurrent batch and the no-subscriber diagnostic) and reports each problem; read it before measuring. `--measure` runs the frozen counts. `--route HARNESS:EVENT` (repeatable) selects routes, `HARNESS:EVENT@CASE` the manifest that names a case; it never changes their workload. Each route runs in its own process under the table's 10-minute wall bound and names itself for the harness by writing the harness command to its `/proc` comm. The name is written after startup because Node 24 and later rename the main thread then (for example `node-MainThread`). Its command line stays the runner's own. Before timing anything, the route checks that a hook-shaped child (a node process under `/bin/sh`, resolving with the candidate's adapter) finds the route process itself as its session. A route whose hooks would resolve no session, or an outer one such as the Claude Code session that launched the runner, refuses. Each result records that check as `harnessAncestor`, and the judge fails a result without a passing one. The route writes `OUT/<harness>-<event>/<runtime>.json` (`<harness>-<event>_<case>` for a manifest that names a case) atomically with raw samples, load snapshots (`/proc/loadavg` on Linux, formatted `os.loadavg()` elsewhere), `contested` load-ceiling metadata, the candidate commit, both candidate config digests, the programs selected, the manifest set's digest and the fixture work digests. On rerun into the same `--output` directory for the same commit, manifest set and mode, `--pilot` skips any already-written route, while `--measure` skips routes whose prior result passed or recorded a genuine idle miss and automatically re-measures routes whose prior result was `inconclusive` on its own; never mix samples from different runs. The runner owns cleanup of every process it starts, including baseline branches and the timeout program's grandchild: it records survivors before reaping them and marks that sample failed.

For agy, give the bundle's `agy-manifest.json` as `--baseline-manifest`, with `--route agy:SessionStart`, `--route agy:Stop` or neither. Each route process names itself `agy`. On agy Stop, the missing-first-command and timeout conditions replace the one subscriber with role `guard`, wherever it sits (hq's file puts the observer first), and the runner refuses a Stop config with no guard or with several; every other route, on every harness, still has its first subscriber replaced. Under both conditions agy Stop expects relay's fail-open reply: empty stdout, exit `0` and a diagnostic on stderr. A `continue` reply, which is what hq's bridge gives when its owner cannot run, fails the sample: the pilot reports `expected fail-open, observed refusal`, and the judge reports such a timeout sample as `timeout with grandchild cleanup did not complete`, so read the sample's `expected` and `observed` fields for the cause. agy's missing and timeout samples also record relay's `stdout`; on SessionStart it shows the `injectSteps` reply the notices reached. Each result keeps `candidate.configSha256`, the frozen template, beside `candidate.measuredConfigSha256`, the config that run rendered, so two output directories give two measured digests and one template hash. agy runs one event's matching hooks in order (`schedules.agy` in `workload.json`, from the agy `schedule` probe), so its manifests carry `schedule.kind: "serial"`, both sides run their branches one after another, and the judge fails an agy result whose baseline ran in parallel. An agy timed input carries the run's fixture directory in `workspacePaths[0]` (see [Timed inputs and wiring](#timed-inputs-and-wiring)).

**Busy-host measurements and load preflight.** `--measure` may run on a moderately busy host (`load1 <= max(3.3, 0.34 * cpus)`: `10.88` on 32 cores, `3.30` on 8 cores). Before starting each route, `--measure` checks current `load1` (`--pilot` never refuses on load): when load exceeds the preflight ceiling (or is unreadable), `run.mjs` prints a diagnostic to stderr and exits **`75`** without overwriting prior route files, leaving completed routes in `--output` intact for resumption. Pass `--require-idle` during dedicated idle windows to tighten preflight to `max(2.6, 0.12 * cpus)` (`3.84` on 32 cores, `2.60` on 8 cores), `--max-load-per-core <float>` to override the ceiling explicitly (mutually exclusive with `--require-idle`; invalid or conflicting flags exit `2`), or `--allow-contested` to record diagnostic samples above the ceiling without bypassing `judge.mjs`. If `judge.mjs` returns `verdict: "passed"` on a busy run, the result qualifies without an idle-host window; if `run.mjs` exits `75` or `judge.mjs` returns `verdict: "inconclusive"`, rerun into the same `--output` when host load drops or queue an idle window. Only a bound miss on an uncontested idle run (`verdict: "failed"`) is a genuine route failure.

## Judge

`node scripts/hook-qualification/judge.mjs RESULT.json...` judges one route from every host's and runtime's result and returns a three-way `verdict` (`"passed"`, `"inconclusive"`, or `"failed"`), exiting `0` only when `verdict === "passed"` and `1` on `"failed"` or `"inconclusive"` (`2` on usage error): one host is enough, and every host given needs a Node 22 and a development-runtime run and is judged on its own, with one clean candidate commit and config template, a measured config digest in every result, each host against its own manifest and its exact deployed package, the harness's verified branch scheduling (Claude Code and Codex run matching hooks in parallel, agy in order), the replacement map's work on both sides with the same fixture work per invocation, every condition's exact sample count with no failed, excluded or surviving call and no candidate failure diagnostic, warm samples in one runtime directory and every cold sample in its own, and every bound. Completeness and soundness violations always return `"failed"` regardless of host load.

A result is classified as `idle` only when all 8 recorded load snapshots (`start`, `supervisorAlone`, `warm`, `cold`, `missing`, `timeout`, `concurrent`, `end`) are finite with `max(load1) <= max(2.6, 0.12 * cpus)` and every baseline tail spread (`Q_q(B) - B.p50`) stays within `qualification.contention.idleBaselineSpreadMs`. On a non-idle (`busy`) run, passing additionally requires `max(load1) <= max(3.3, 0.34 * cpus)` and every delta bound met against the capped baseline `min(Q_q(B), B.p50 + S_idle_floor)` (which never exceeds `Q_q(B)`, so the rule is never looser than idle judging). Any latency bound miss, missing/unreadable load snapshot, excess load, or capped-baseline exceedance on a non-idle run records `"inconclusive"` (`inconclusive: true`, with `inconclusiveReasons` also included in `failures` for single-runtime local reporting) instead of `"failed"`. One runtime's results never qualify a route. For a declared addition it also requires the addition evidence described under [Candidate-only addressed guard](#candidate-only-addressed-guard) or [Candidate-only mid-turn notices](#candidate-only-mid-turn-notices). Results for one matcher case are judged apart from the route's other cases. Its `evidence` lines (`host=NAME outerMs=N runtime=... commit=... template=... measured=... load=idle|busy(maxLoad1=...,maxPerCore=...)|unknown`, naming the budget, both candidate config digests, and the load regime) are what the build route's `latency` check cites; a failed route keeps `latency` non-passed with an open owner and the failing bound as its reason, unless the user rules on the miss (see [Record a build result](#record-a-build-result)).

## A host on another platform

A second host is measured only when it runs another platform, for example macOS beside Linux; hosts that share a platform and configuration are covered by one. For a host this session cannot run on, hand its operator the candidate commit, the route template, fixture config inputs and this guide. The operator captures that host's own settings and deployment, prepares and freezes the fixture bundle, runs the pilot and the measurement on both runtimes, and returns the `OUT` directory. Judge each platform's results on their own: install matches build entries by platform, so each platform's passing routes become that platform's own build entry.

## Record a build result

Record a passing route in the record's build entry for the measured relay commit, composition digest and platform: its event and role, the outer budget it was measured at, the matcher cases its passing manifests timed (`cases`), and the judge's `host=` evidence lines under `latency`. A case that misses a bound is recorded as passed only on the user's ruling for it, as [adapters.md](../adapters.md#route-qualification) describes for the one that exists; its evidence quotes the ruling beside the missed numbers. A route the workload did not time for one of its binding's cases stays unqualified until a benchmark that covers that case is measured, with a manifest naming it (`case`) when its payload differs from the route's other cases, as Claude Code `PreToolUse`'s `AskUserQuestion` does. Remeasure only when the relay commit, the composition digest, the platform or the benchmark changes; widen the benchmark when the contract probe shows a decoded field or entry shape the timed input lacks.

## Contract probe

`scripts/hook-qualification/contract.mjs` records, for each installed harness version and session mode, the contract checks of every route the installer binds: `selection`, `decode`, `nativeReply`, `liveDelivery`, `retryFlag` and `outerFailure`, and the native context limit. One run, for one harness version and mode, does the following in order:

1. **Selection.** It writes the installer's own bindings (`planHooks` from this checkout) over the host's hook table for that harness (the first `--settings` file for Claude Code; the first declared Codex hooks file for Codex, or `{ "hooks": {} }` when `watch` has none) into a scratch file, runs the harness's selection programs (`routes` and `default` for Claude Code, whose startup, resumed and — interactively when `SessionStart` selects `clear` — `/clear` turns show SessionStart's cases; `routes` for Codex), and judges every route on the run that elicits it. A host relay entry must have the matcher the installer gives that route, where an absent matcher, an empty one and `*` are the same. The one exception is Claude Code `SessionStart`, where `startup|resume|clear` is kept, so widened settings keep one relay writer. Any other matcher refuses the run with `host settings: ...`, the same reason `gaps.mjs` reports as `probe`.
2. **Decode.** It compares each route's live payloads with the benchmark's timed inputs (`--manifest-set SET[=FIXTURE]`, repeatable), as `decode.mjs --live` does. Each manifest times one payload. A case is compared with the manifest that names it (`case`), else with the route's manifest that names none, the first of each across the sets given. A shown case whose every decoded field and shape that input covers passes, even when the input's own payload is of another case. A difference is drift only in the case the input's payload is of; in any other case (Claude Code `PreToolUse`'s `AskUserQuestion` until a set holds a manifest for it) it leaves the cell `unknown`. A harness route with no manifest in `--manifest-set` leaves the decode cell `unknown`, a coverage gap rather than a harness change. Every Codex installer route has a [decode-only timed input](#codex-decode-only-timed-inputs).
3. **Live probes.** It runs `delivery`, `stop-retry`, `outer-timeout` and `outer-kill` (see [Live native probes](#live-native-probes)) in the run's session mode.

Claude Code and Codex are each probed in interactive and print mode; agy is run by hand, also in both modes (see [agy contract run](#agy-contract-run)). agy print mode is `agy -p`: each turn is one process, a later turn resuming the first turn's conversation with `--conversation`. Codex print mode is `codex exec`: each turn is one process, the later turns resuming the first turn's thread with `codex exec resume`. A case the mode cannot show is recorded `not-applicable`: the Notification cases and `SessionStart`'s `clear` case in Claude Code print mode, and `AskUserQuestion` when `-p` reports it as an unknown tool.

Each run uses the harness binary on `PATH` (or `--harness-bin`; agy's binary is found without `PATH`, as [agy contract run](#agy-contract-run) says), a private tmux server for an interactive session, a loopback-only network namespace, a scratch `HOME` and relay state inside its run directory, an environment built key by key (`PATH`, `HOME`, `LANG`, `RELAY_STATE_DIR`) and a local stub model, so no model charge arises. It changes no host hook, setting, `PATH` entry or service. It refuses a relay checkout whose runtime files (`bin`, `src`, `package.json`) have uncommitted changes, and, before anything is loaded or any attempt reserved, a checkout whose runtime dependencies do not resolve: every subcommand exits `2` naming the missing package and `just setup` (`RELAY_DROPBOX_IGNORE=1 just setup` for a Dropbox-synced Linux checkout). The run appends one contract block, each cell `passed`, `drift`, `unknown` or `not-applicable` as that run observed it, to the host contract store (`RELAY_STATE_DIR`, or `$XDG_STATE_HOME/relay`, then `qualification/<harness>.json`), where `relay install` merges it over the committed record. Raw run material goes to a new private directory under the same state directory, `contract-runs/<harness>-<version>-<mode>-<stamp>/` (`block.json` or `failure.json`, `supervisor.log`, `survivors.json` and the selection and live probe run directories). Every attempt first prunes run directories older than 14 days; the verdict stays in the store.

```sh
bwrap --dev-bind / / --unshare-net --die-with-parent \
  node scripts/hook-qualification/contract.mjs run --harness claude-code --mode print --reason "REASON" \
    --settings FILE [--settings FILE]... --manifest-set SET=FIXTURE [--harness-bin PATH] [--workload FILE] [--promote-to HARNESS=FILE]...
node scripts/hook-qualification/contract.mjs watch --settings FILE [--settings FILE]... --manifest-set SET=FIXTURE [--promote-to HARNESS=FILE]...
node scripts/hook-qualification/contract.mjs promote --harness claude-code|codex --to FILE
node scripts/hook-qualification/contract.mjs alarms [--all]
node scripts/hook-qualification/contract.mjs recovered --alarm ID --settings FILE [--settings FILE]...
```

`--settings FILE` is repeatable and required by `run`, `watch` and `recovered`, which refuse without it (exit `2`): it declares every harness settings file on the host whose hook table may wire a relay route, one per harness home, including homes rendered outside `relay install` (such as a second Claude Code home launched through a `CLAUDE_CONFIG_DIR` override) and each Codex `hooks.json`. Each such file is given untyped, as `--settings FILE`. An agy hooks file is declared as `--settings agy=FILE` instead (see [agy contract run](#agy-contract-run)): agy reads only files declared so, and Claude Code and Codex never read them. Any other `NAME=` prefix with no `/` before its `=` is refused (exit `2`), so write a relative path whose first `=` comes before any `/` as `./PATH`; an absolute path is never mistaken for a declaration. Drift alarms scan exactly the files declared for their harness and, for Claude Code and Codex, the store's cutover targets. List the Claude Code settings file the selection run should plan over first: `run --harness claude-code` and `watch` refuse (exit `2`) a first file that cannot be read or that wires relay hooks only for another harness. For Codex, `run --harness codex` and `watch` select the first readable `--settings` file wiring relay Codex hooks, or else the first readable file wiring no other harness (`run --harness codex` refuses with exit `2` when none is readable or every readable file wires another harness; `watch` plans over `{ "hooks": {} }` when no Codex file is declared).

- **`run`** is a manual run. Start it under `bwrap` as shown: it refuses unless only the loopback interface is visible. `--reason` is recorded with the attempt as `manual: REASON`. With `--promote-to` naming the run's harness, a completed attempt is then promoted (see [Probing host and promotion](#probing-host-and-promotion)). It exits `0` when the attempt completed (and, with `--promote-to`, was promoted), `1` when it was refused, did not complete or was not promoted, and `2` on a usage error.
- **`watch`** is one detection pass, the unit the timer runs. It launches each run under `bwrap` itself, so `bwrap` must be on its `PATH`. A pass holds `qualification/watch.lock` under the state directory, and an overlapping pass skips. Every pass runs every step:
  1. **Promote, then alarms.** With `--promote-to`, each named harness's store is promoted into its shared file, so a promotion that succeeds now clears its alarm. Then every outstanding alarm is raised again: each drift alarm is first rechecked as `recovered` does, and cleared when its route has recovered, and every alarm still active is written to the pass's output. When any of them has gone a day without a desktop notice (or has never had one), one summary notice stands for all of them (see [Alarms](#alarms)).
  2. **Detect.** For each probed harness (`claude`, `codex`) it looks on `PATH` and reads `--version`. A harness not on `PATH` raises a cannot-run alarm when the host has contract observations or recorded cutovers for it in its store, or a declared `--settings` file wires a relay hook for it (the committed record is the same on every host, so it does not count), because its carried cells would otherwise keep admitting with no probe to replace them; that alarm clears once the binary is found again. A harness the host holds none of these for is skipped silently. A version that cannot be read raises a cannot-run alarm for that harness, which clears once the version reads again. Cannot-run alarms for a version the harness has moved on from are cleared.
  3. **Reserve, then run.** Each mode of each detected version that is eligible (see [Attempts](#attempts)) is reserved and run, one at a time.
  4. **Record, alarm and promote.** Each attempt's outcome is recorded, then its alarms are raised, and a completed attempt is promoted when `--promote-to` names its harness.

  It exits `0` when the pass ran to the end, even when it launched nothing.
- **`promote --harness H --to FILE`** promotes the harness's store into FILE once, as a pass does. It prints `promoted:` with the count added and the total, exiting `0`, or `refused:` with the cause, exiting `1` and raising (or keeping) the promote-failed alarm.
- **`alarms`** prints each active alarm's id and text; `--all` includes cleared alarms with when and why they cleared.
- **`recovered --alarm ID`** rereads the hook tables of the declared `--settings` files, every recorded cutover target and every file the drift alarm has named. It clears the alarm when the installed harness version now has the check `passed` or `not-applicable` at exactly that version and mode (this checkout's committed record merged with the store), or when the alarm has named at least one settings file and no relay `hook` command for that harness carrying the route key remains in any file it read. An alarm that named no file (its scan found no wiring) is kept and says so: finding nothing means the scan missed the route's hook table. A file that cannot be read counts as still wired. It also clears an alarm for a version this host no longer runs once the installed version's probe records the same check `passed` or `not-applicable`, or records it `drift` while the installed version's own drift alarm for that route and check is active: the alarm is this host's observation of a version it has left. An `unknown` cell, no probe of the installed version yet, or a drift no active alarm carries (a drift from the committed record, or one whose alarm has cleared) keeps it, so a drift never loses its last active alarm this way and install still carries the older drift past an unknown. An alarm naming a file outside this host's home (its real path is not under the real path of `$HOME`, as for a home hq renders into its synced checkout) is otherwise never cleared by the installed version, in a pass or here: while its own version is installed, other hosts read that file and run their own versions, so only removing the route from it clears the alarm. It exits `0` when it cleared the alarm and `1` otherwise. A cannot-run alarm is not cleared this way: it clears when its mode completes an attempt at that version, or when the harness moves to another version. Nor is a promote-failed alarm: it clears on the next successful promotion.

### Probing host and promotion

One host per platform probes: the operator chooses it and declares it, per harness, in `probing-hosts.json` (`{"schema": 1, "writers": [{"harness": "claude-code", "platform": "linux", "host": "NODE-NAME"}]}`, `host` being the node name `uname -n` prints), committed beside the shared observations files it governs (for hq, `local/harnesses/qualification/`). Only that host installs the timer units, with `--promote-to` naming each harness's `<harness>.observations.json`. Every other host runs no probe, timer or relay checkout dependencies and needs no lingering; `relay install --observations FILE` (or hq's admission) reads the shared file the probing host promoted, so such a host is admitted at a harness version once that version's observations have been promoted and synced.

Promotion appends to the shared file every store observation it lacks, by attempt id, each block whole, and replaces the file atomically with the mode of a new file in that directory; the lock is host-local (`<store>.promote.lock`). It reads the declaration first and refuses, before reading or writing the shared file and whether or not that file exists, unless the declaration names this host and platform for the harness, so a host that sees the file missing because the writer's first copy has not synced yet still refuses. A declaration naming two hosts for one harness is invalid on every host. It never creates or edits the declaration: moving the probing role is an operator edit of `probing-hosts.json`, made while neither host promotes. A manual probe on another host stays in that host's store.

**Exposure on a host that does not probe.** After a harness release, such a host runs on carried cells until the probing host's observation of that version reaches it, even when both update together: detection (the hourly pass, so up to about an hour after the probing host installs the version), the probe (up to 20 minutes per mode), promotion, and the file sync, which has no bound when sync stalls; installing the version there first adds the time until the probing host installs it. Until the file arrives, a new install of a fail-closed Stop route there waits for its exact-version `retryFlag` pass, other eligible routes are admitted on carried cells with the carried warning, and a drift already observed on the probing host is not yet enforced there. No alarm is raised on that host during the window, and no probe or timer on it shortens it.

### Attempts

The store keeps each run as an attempt under `attempts[version][mode]`: `{id, started, ended, outcome, cause, established, process, by, runDir}`, where `process` is the reserving process's handle from relay's process view (`{platform, host, bootId, pid, start}`, `start` being its kernel start time).

- `outcome` is `running` (reserved and launched, no result yet), `completed` (the block was written, whatever its cells say), `failed-to-run` (the harness or probe could not start or finish), `deadline` (the run passed its limit) or `interrupted` (a `running` attempt whose process is gone, whose pid now belongs to another process with a different start time, or whose boot id differs, found by a later pass or run; an attempt whose process cannot be read stays `running`).
- **Reservation before launch.** Timer and manual runs share one path. Under the store lock, the probe marks interrupted attempts, checks eligibility, appends the attempt as `running` with its process handle and `by` (`watch`, or `manual: REASON`), and flushes the store to disk before releasing the lock. Only then does it launch the harness. A crash after launch therefore always leaves a counted attempt.
- **Established causes.** `established` is true only when the failure names its cause: a preflight refusal naming a missing prerequisite (`bwrap` for a pass, `tmux` for an interactive run, a harness binary that is not executable, uncommitted relay runtime changes), or a harness error the probe records verbatim. A timeout, a crash, an interrupted attempt or an exit with no result is not established.
- **Eligibility.** A mode at a version may run only when it has no `completed` or `running` attempt and fewer than 2 counted attempts, and, when it has 1, that attempt failed on an established cause that the preflight no longer finds. The preflight rechecks every prerequisite and the recorded cause itself: for a harness error it reads `--version` again, so a cause still present uses up no attempt. An unestablished failure is never retried automatically.
- **Deadline.** Each run has a hard 20-minute deadline. It runs in its own process group, which is killed at the deadline. Once the group leader is gone, every survivor (a member of the group, or a process whose environment names a path inside the run directory, such as the private tmux server) is ended and listed in `survivors.json`.
- **Cap.** No harness version and mode gets more than 2 attempts: at most 4 runs per Claude Code or Codex version (two modes each). A version whose attempts are exhausted keeps its carried cells and its active cannot-run alarm until someone acts.
- **Reset.** Running past the cap exceeds the standing grant, so it needs fresh authority: `contract.mjs run ... --reset-attempts --authority "<who approved, when, where>"`. The reset sets aside every counted attempt of that version and mode and appends `{version, mode, at, authority, by, attempts}` to the store's `resets`. It refuses while an attempt is running, and `--authority` is accepted only with `--reset-attempts`.

### Alarms

Alarms are kept in the store's `alarms` list until cleared. Each new alarm is shown once as a critical desktop notice through `notify-send` when a session bus is available (`DBUS_SESSION_BUS_ADDRESS`, or `$XDG_RUNTIME_DIR/bus`), and printed on the pass's output. Every later pass prints every active alarm's full text again (`journalctl --user -u relay-contract-watch`), but sends no notice for it one by one. Instead, when any active alarm has gone a day without a notice, or has never had one (an alarm raised before notices were tracked), the pass sends one `summary` notice: how many alarms are active, counted per harness, version, mode and kind, and where to read them. Each alarm records the time of its last notice in `lastNotified`, and the summary counts as a notice for every alarm it covers, so while alarms stay active the summary comes at most once a day.

- A **drift alarm** is raised for each `drift` cell a completed attempt wrote. It names the route, its role, the failed check, the harness version and mode, and the cell's evidence. It names each settings file whose hook table wires a relay `hook` command for that harness carrying the route key, among the declared `--settings` files and every target in the store's `cutovers`, and keeps every file it has named (in its `files`) for its recovery check. When it names none, it says the scan found no wiring. For each such file it gives the latest recorded cutover (its artifact, date and frozen recovery command, and every file that rollback would restore) or, when none is recorded, the hand edit. An observer route's alarm says that the route cannot block the harness. What to do is in [hook-install-rollback.md](hook-install-rollback.md#drift-alarm).
- A **promote-failed alarm** (`promote-failed-<harness>`) is raised when promotion refuses (no declaration, another host declared, an invalid declaration or shared file) or cannot write, naming the target and the cause, and stays active until a promotion succeeds. Promotion never edits the store, so the observation stays in this host's store meanwhile.
- A **cannot-run alarm** is raised on the first attempt that does not complete (`failed-to-run`, `deadline` or `interrupted`) and stays active until the mode completes an attempt at that version. It names the version, mode, outcome and cause, and whether a retry is still possible: on the next pass, once a named cause clears (for example "waiting for: tmux is not on PATH"), or only by a manual reset.

### Codex decode-only timed inputs

`scripts/hook-qualification/codex-decode-inputs.json` holds one decode-only timed input for every Codex installer route, so a Codex route's decode cell is compared on every host without that host's latency manifests. It is a schema-1 manifest set whose manifests hold only `harness`, `mode`, `event`, `fixture`, `payload` and optional `padField`, with no branches, candidate config or deployed baseline. The probe and `decode.mjs` build each timed input from those fields alone, exactly as `run.mjs` would time it; `run.mjs` refuses such a set, so it never stands in for latency evidence. Each payload is the route's decoder fixture in `tests/fixtures/hook-events` minus `cwd`, plus each raw field the live harness sends, padded on a field that stays valid at the workload's `payloadBytes`. Where the measured Codex latency manifests time a route, its entry carries the same payload and `padField`, so decode compares live payloads with the input the latency was measured on. `PreToolUse`'s one case (matcher `*`) also selects `spawn_agent` and `wait_agent` calls, so its `tool_input` carries their keys beside `command`. Codex `SessionEnd` has no latency manifest, since no measured subscriber selects it, and its entry is decode-only. Pass the file to the contract probe with its own `--manifest-set` (the timer unit's from its checkout). A synthetic payload names no host, so every host may use it. When a live run shows a decoded field or entry shape an entry lacks, widen that entry and the matching latency manifest together.

### agy contract run

agy is a run-only harness: `run`, `alarms` and `recovered` take it, while `watch`, the timer units, `promote` and `--promote-to` do not. No agy probe therefore runs unattended, and an agy block stays in this host's store until it is copied into the committed record by hand. agy runs in interactive and print mode, each its own run, so a version gets at most 4 attempts (two per mode). Every run needs the user's bounded host-use grant for the exact binary (see [agy probes](#agy-probes)).

```sh
bwrap --dev-bind / / --unshare-net --die-with-parent \
  node scripts/hook-qualification/contract.mjs run --harness agy --mode MODE --reason "REASON" \
    --selection-input SAVED_AGY_HOOKS --settings agy=LIVE_AGY_HOOKS \
    --manifest-set scripts/hook-qualification/agy-route-templates.json \
    --expect-binary-sha256 SHA [--harness-bin PATH] [--workload FILE]
```

- `MODE` is `interactive` or `print`; each is its own run with its own block.
- `--selection-input` is a saved copy of hq's rendered agy hooks file, which the selection run plans over. The run reads it and never writes it. It is not a wiring path: no alarm records it and no recovery reads it, so changing or removing it changes no wiring verdict.
- `--settings agy=LIVE_AGY_HOOKS` declares the live wiring: hq's rendered agy hooks file, which drift alarms scan. The run needs exactly one `agy=` file and plans nothing over it. An agy hooks file has no key that tells it from another harness's file, so it is declared, never inferred: an untyped `--settings FILE` is never read as agy, and untyped files given beside it are left to Claude Code and Codex.
- `--manifest-set` names the agy route templates, so decode is judged in the same run against the input the build measurement times.
- `--expect-binary-sha256` is the sha256 of the agy binary the grant names, as 64 lowercase hex digits.
- The binary is `--harness-bin`, else `$AGY_BIN`, else `~/.local/share/agy/agy`, and must be an ELF executable. `PATH` is never searched: `agy` there is hq's launcher script, which the ELF check refuses.

`run --harness agy` exits `2` with a usage error, before anything runs the binary and before any attempt is reserved, when:

- `--selection-input` or `--expect-binary-sha256` is missing, or the digest is not 64 lowercase hex digits (both options are refused with any other harness, and with any command but `run` and the reserved run's own `probe`);
- `--mode` is neither `interactive` nor `print`, or `--reason` is missing;
- no `--settings agy=FILE` is given, or two different ones are, or the one given does not read as an agy hooks file with one enabled group;
- the selection input does not read as an agy hooks file with one enabled group, or is one of the `--settings` files (of either kind) by real path;
- an interface other than loopback is visible;
- the binary cannot be resolved or is not an ELF executable;
- the binary's sha256 differs from `--expect-binary-sha256`; the refusal names both digests;
- `--promote-to` names agy.

The run then reserves its attempt and does the steps above for agy:

1. **Selection.** The `conversations` program replaces each deployed relay line on SessionStart and Stop in the saved copy with the planned relay line (`planHooks` from this checkout, given agy's SessionStart and Stop bindings), turns every entry, hq's own included, into a recorder, so no host command runs, and drives conversations A and B, one turn each. In interactive mode that is one agy session in a private tmux server, with `/new` between them; in print mode it is one `agy -p` process per conversation, and a conversation's window runs from just before its process starts to its exit. The verdict judges each conversation on its own: exactly the selected entries, once each, on its SessionStart and on its Stop. A missing dispatch, a duplicated entry or an entry recorded under the other conversation is `drift`; an unreadable or incomplete run is `unknown`. agy has no matcher cases on these events, so selection records the case `all`.
2. **Decode.** Both conversations' payloads are compared with the agy route templates.
3. **Live probes.** `delivery`, `stop-retry`, `outer-timeout` and `outer-kill` (see [agy probes](#agy-probes)).

The block has exactly SessionStart (notice, observer) and Stop (guard, observer). agy Stop has no retry escape, so `retryFlag` is `not-applicable` on every row; the `stop-retry` probe supplies the Stop guard's `liveDelivery` and `nativeReply` instead.

The run pins the binary: it hashes it before the first `--version`, again before the selection launch, before each live probe's launch and before the closing `--version`, and requires the identity each completed selection run and live probe recorded (`binary` in its `probe.json`: path, sha256 and version) to equal the pin. A mismatch ends the attempt with `failure.json` naming `pinned` and `found`, and writes no block. Its cause is not established, so another attempt at that version needs `--reset-attempts --authority`, which is a fresh grant.

Alarms work as for the other harnesses, with these differences. An agy alarm is judged only over the files declared `--settings agy=FILE`: no untyped file and no cutover target (relay records cutovers only for the Claude Code and Codex files it installs) is read for it, so an untyped file, whatever it holds, never holds or clears an agy alarm. A drift alarm names each `agy=` file whose agy group wires the route through a relay `hook --harness agy` line; a relay command passed to hq's bridge as a `--delegate` does not count, and the alarm text names the group's event list instead of `hooks.<event>`. Every file an agy alarm names was declared `agy=`, so its stored `files` need no other mark, and recovery reads each of them as agy again. Each `agy=` file is read only through agy-hooks.mjs, which requires exactly one group whose `enabled` is `true`: a file it refuses (no `enabled` key, a disabled group, several groups, a Claude Code file declared `agy=`, or text that is not JSON) counts as unreadable and keeps an agy alarm active, while a missing file wires nothing. `alarms` lists agy alarms. `recovered --alarm ID --settings agy=LIVE_AGY_HOOKS` reads the installed agy version through the same binary resolution, never `PATH`, and runs no sha256 check; its alarm text names that form. `watch` neither raises agy alarms again nor clears them.

### Timer units

`scripts/hook-qualification/systemd/relay-contract-watch.service` runs one `watch` pass (`Type=oneshot`, `TimeoutStartSec=90min`, `KillMode=control-group`), and `relay-contract-watch.timer` runs it hourly (`Persistent=true`, up to 5 minutes' random delay). They are templates: before installing them as user units, replace `@CHECKOUT@` (the clean relay checkout the probe runs from, set up by `just setup`), `@NODE@` (Node 22 or later), `@PATH@` (a `PATH` that finds `claude`, `codex`, `bwrap` and `tmux`), `@MANIFEST_SETS@`, one `--manifest-set SET[=FIXTURE]` per set of timed inputs (each harness's latency manifests and any decode-only timed input), `@SETTINGS@`, which expands to one `--settings FILE` per harness settings file on the host (every Claude Code home, hq-rendered ones included, and each Codex `hooks.json`; the Claude Code file the selection run plans over first), for example `--settings /home/u/.claude/settings.json --settings /home/u/hq/harnesses/claude/work/settings.json`, and `@PROMOTE@`, one `--promote-to HARNESS=FILE` per probed harness naming its shared observations file. Systemd does not expand a glob or a variable there, so write each path out. Only the platform's probing host installs these units.

Enabling the timer is a persistent host change, asked for at activation together with the standing grant below: copy the filled units into the user unit directory, then run `systemctl --user daemon-reload` and `systemctl --user enable --now relay-contract-watch.timer`. Its passes log to `journalctl --user -u relay-contract-watch`. `systemctl --user disable --now relay-contract-watch.timer` stops it and revokes the grant.

Proposed standing grant, for the user to approve or edit at activation. It is not yet granted: until it is, each run needs the user's host-use approval at that moment.

> The relay contract probe may run unattended on this host whenever a new installed harness version is detected, and on request. Each run:
> - uses the harness binary on `PATH` in a private tmux server, inside a loopback-only network namespace;
> - uses a scratch home under `$XDG_STATE_HOME/relay/contract-runs/` and a local stub model, so no model charges arise;
> - changes no host hook, setting, `PATH` entry or service.
>
> There are at most 4 runs per harness version (two modes, each with one retry on an established cause), and each run is limited to 20 minutes. Results and alarms go to `$XDG_STATE_HOME/relay/qualification/`. Disabling the timer revokes this grant.

agy is outside the timer and this grant: each agy run needs its own grant (see [agy probes](#agy-probes)).

## Selection, decode and wiring tools

The contract probe runs the selection and decode tools itself. Run them by hand to investigate a `drift` or `unknown` cell, or when freezing a manifest; `wiring.mjs` checks before a measurement that the baseline a manifest records is the one its host has installed.

### Timed inputs and wiring

Run the decoder from a checkout containing this reviewed tooling; a historical measured checkout may predate `decode.mjs`. Pass the measured relay checkout explicitly as `--candidate` so normalization uses the measured code, and pass the exact workload file used by that measurement. Each positional argument is a manifest set, optionally followed by `=` and the fixture directory the runner actually used: `resolve(dirname(ORIGINAL_MANIFEST_SET), manifest.fixture)`. Use that override whenever an archived bundle has moved, because fixture-relative `cwd` bytes are part of the timed input. Do not substitute a `prepare.json` output path merely because it exists: the original manifest may have been frozen elsewhere, and `prepare.json` alone does not establish the runner's manifest-resolved fixture. Without the override, the tool resolves `manifest.fixture` beside the set file, as the runner does for an unmoved bundle.

```sh
node scripts/hook-qualification/decode.mjs \
  --candidate MEASURED_CHECKOUT --workload MEASURED_WORKLOAD \
  HOST_SET=HOST_MEASUREMENT_FIXTURE... > decode-timed-inputs.json
```

The schema-1 report records each timed input's original `cwd`, total and padded byte counts, and normalized `kind`, `cwd`, `identity`, `facts` and `private` fields. An invalid decoded field, such as the padded relative `scratchpadDir`, is retained explicitly. A normalization exception produces an error entry and a nonzero exit. Use the decoded objects as the expected-event evidence; do not recreate the padding in another script.

An agy timed input differs from its route template in one field. relay's agy adapter takes the subscribers' working directory from `workspacePaths[0]`, and a subscriber started in a directory that does not exist fails to spawn, so the shared `buildTimedInput` replaces the template's placeholder there (`/work/project`) with the run's working directory, the fixture's `cwd`, as it already does for `cwd`. The runner, `decode.mjs` and the contract probe all build inputs through it, so the decode report's `cwd` and decoded `cwd` for an agy route show the fixture directory, not the template's value. A live-versus-timed decode compares scalars by type, not value, so the substitution changes no decode verdict. Claude Code and Codex inputs are built as before.

On each host, check its own manifests against its own frozen settings snapshot and the repository that tracks the harness settings files (hq's `local`, a separate Git top level inside the hq checkout):

```sh
node scripts/hook-qualification/wiring.mjs \
  --settings-root HQ_LOCAL_CHECKOUT --snapshot FROZEN_SETTINGS HOST_MANIFEST_SET... > wiring-HOST.out
```

Every harness is checked the same way. Each manifest's `settings` names `repository: "hq-local"`, a full `commit`, the file's `path` in that repository and its `blob`. The tool reads the file at that commit, not the live file, and refuses a blob that is not the commit's. The baseline is the composition being replaced, so a host that has already moved to the new composition can still have the old one measured, as long as that relay package and subscriber file are still installed.

It verifies a nonempty manifest set, that the executing hostname equals each set's and manifest's recorded host, the snapshot digest, that the recorded and snapshot hooks tables are the same (for agy, the event tables of the file's one group), and the relay entry's outer budget. The relay package and subscriber file that the recorded relay line names are hashed on disk, because the measurement runs them. Settings outside `hooks` are not compared, and the recorded commit and blob appear in its `(info)` line. It runs only read-only Git commands in the settings root and does not read or name the harness settings link. On a host this session cannot run on, run it read-only through the ordinary authorized SSH route. Whether the live settings match is a separate operator check, as is the settings-link `readlink -f` check when required.

`freeze.mjs` still records `repository: "hq"` for a Claude Code manifest, which this check refuses.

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

The verdict compares each event's actual entry indices and raw recorder payloads with `expected-entries.json`: every SessionStart entry has one `source: startup` and one `source: resume` payload (plus, in an interactive run whose SessionStart binding selects `clear`, one `source: clear` payload per selected entry carrying a single new `session_id` distinct from `startup`/`resume`, while compaction stays outside the route and never counts as a new session), and every Stop entry has one payload per turn (two, or three with the cleared turn on the new `session_id`). Current millisecond-plus-PID filenames are joined to their recorder invocation by event, index and PID; original nanosecond archive filenames are joined by their timestamp within that invocation's start/end (or start/timeout) window. A run must use one payload format throughout, and recorder log lines must carry valid structured indices, PIDs and timestamps. Malformed or duplicate filenames, PID-less current files, mixed formats, invalid log records, unexpected start or end indices, unmatched or extra payloads, post-end replacements and repeated-in-one-turn entries fail. All time windows use exact integer nanoseconds; archive mtimes do not affect the verdict. `map` validates a declared `candidateOnly` addition and reports it as running inside the candidate relay, since it adds no settings entry. It then checks every baseline and retained-candidate branch through the manifest's branch names (or an explicit branch `settingsEntry`), including one-to-many splits such as `claude-sessionstart.*`, checks native references in `replacementMap`, and requires retained candidate entries to keep the baseline command, matcher and timeout exactly.

For the timing variant, choose a sleep longer than a configured short timeout and shorter than the timeout values you need to show completing (8 s distinguishes the recorded 5 s `turn-pause` entry from the 600 s and default entries):

```sh
node scripts/hook-qualification/selection.mjs run \
  --settings BASELINE_SETTINGS --output "$RUNS/baseline-MODE-sleep8" \
  --side baseline --mode MODE --sleep 8 --claude "$CLAUDE"
node scripts/hook-qualification/selection.mjs verdict --sleep 8 "$RUNS/baseline-MODE-sleep8"
```

The timing verdict requires recorder starts and ends for longer/default entries on both turns, plus each turn's own harness debug log carrying the exact timeout diagnostic (for example `timed out after 5000ms`) for each short entry. Two diagnostics from one turn cannot stand in for the other turn. It exercises the short timeout exactly; longer/default entries establish only a lower bound, not their exact expiry. `null` and absent timeout fields both mean the harness default.

### Routes with matchers and other events

The same commands cover the other Claude Code routes (`UserPromptSubmit`, `PreToolUse`, `Notification:idle_prompt`, `Notification:permission_prompt`, `StopFailure`, `SessionEnd`) and the eight Codex interactive routes (`SessionStart`, `SubagentStart`, `UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `Stop`, `SubagentStop`, `SessionEnd`). A manifest's `event` is its relay route key. `wiring.mjs` resolves it to the native event and matcher: `Notification:idle_prompt` binds the one relay `hook` command under the native `Notification` event whose last argument is the route key and whose group matcher selects `idle_prompt`; a command filed under another matcher is refused. Other relay subcommands, such as the native `ask` hook under `PreToolUse`'s `AskUserQuestion` matcher, are never the binding. The report's `(info)` line names the bound event, matcher and hook timeout.

A route's **matcher cases** are those of its own binding, the route's relay `hook` entry, drawn from the expected entries of its native event: one case per literal alternative of a group matcher (`AskUserQuestion`, `startup`, `resume`), plus `other` for invocations no literal names when a wildcard group (`*`, empty or absent) exists, or the single case `all` when no group names a literal, keeping only the cases in which the binding's own group is selected. A route key naming a matcher (`Notification:idle_prompt`) has that one case. Invocations outside those cases are still checked for isolation but need not be shown. The matcher field per event is `source` (SessionStart), `reason` (Claude Code SessionEnd), `notification_type` (Claude Code Notification) and `tool_name` (PreToolUse, PostToolUse, Claude Code PostToolUseFailure); any other event (including Codex SessionEnd, which carries no `reason` matcher field) must use only wildcard matchers, and regular-expression matchers other than `a|b` alternatives are refused rather than interpreted.

Elicit every case with the `routes` program, once per side and mode, on the same binary at version V. V is the first dotted number in the harness's own `--version` output, for every harness; a pre-release suffix is not part of it:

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

For Codex, run `selection.mjs` with `--harness codex --mode interactive --program routes` or `--mode print` (and `--codex PATH` when overriding `PATH`):

```sh
bwrap --dev-bind / / --unshare-net --die-with-parent \
  node scripts/hook-qualification/selection.mjs run --harness codex --program routes \
    --settings "$CODEX_HOOKS" --output "$RUNS/codex-interactive-routes" \
    --side candidate --mode interactive
node scripts/hook-qualification/selection.mjs verdict --harness codex \
  --route PreToolUse --version V --mode interactive "$RUNS/codex-interactive-routes"
```

The Codex interactive program writes the recorder-rewritten `hooks.json` into a private `CODEX_HOME`, starts `codex --dangerously-bypass-hook-trust --no-alt-screen` in a private tmux server against the local scripted Responses provider (`scripts/codex-question/provider.mjs`), and records `probe.json` (`harness: "codex"`, `side`, `mode`, `program`) and `codex-version.txt`. In one session it submits a prompt requesting an escalated `exec_command` (eliciting `SessionStart` on the first turn, `UserPromptSubmit`, `PreToolUse` with `tool_name: "Bash"`, `PermissionRequest`, approval, and `Stop`), submits a second prompt calling `spawn_agent` (`PreToolUse` with `tool_name: "spawn_agent"`, `SubagentStart`, `SubagentStop`, `Stop`), and exits with `/quit` (`SessionEnd`). `judgeRoute` checks each bound Codex event and matcher case (including matching and non-matching `PreToolUse` tool matchers when the hooks table declares literal tool matchers alongside `*`), while `decode.mjs --live` keeps Codex decode tied to Codex timed-input manifests (`unknown` when none are supplied). The same host-use approval applies.

The Codex print program runs the same two prompts as `codex exec --json --dangerously-bypass-hook-trust --skip-git-repo-check` turns with standard input closed, the second resuming the first's thread (`codex exec resume ... THREAD PROMPT`, the thread id read from the first turn's `thread.started` event). It needs no terminal. Each turn starts its own process, so `SessionStart` shows `source: startup` then `resume` and each turn ends with `SessionEnd`. `codex exec` rejects every approval request itself (Codex 0.177.3 prints that it "runs non-interactively and immediately rejects approval requests"), so `PermissionRequest` fires and the escalated command does not run; and it ends the process when the parent's turn ends, so the stub has the parent call `wait_agent` on the spawned child before answering, without which `SubagentStop` never fires. Each turn leaves `result-N.jsonl` and `stderr-N.log` in the run directory.

Judge each route per run, at the version and mode being checked:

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

The per-route `verdict` and `map` outputs and `decode-live-MODE.json` are evidence for that version's and mode's `selection` and `decode` cells, and `wiring-HOST.out` and `decode-timed-inputs.json` for a measurement's inputs. The contract probe records its own cells in the host store; a finding made by hand is recorded in the committed record's contract block, citing these outputs, with the relay release that ships it. Payload size and list lengths are benchmark parameters: install enforces no payload limit.

## Live native probes

Fixture results never fill the `liveDelivery`, `retryFlag` or `outerFailure` contract checks or a native context limit. Those need a live probe on the exact harness version and session mode, recorded with that version, mode, platform, the tested relay commit and the source (the run's verdict, or the harness's own record). The contract probe runs the agent-driven probes below for each mode it covers; run them by hand to investigate a cell. Every probe installs relay only into a scratch configuration pointed at a scratch relay state directory, never the host's live hooks. A probe that cannot be run, or whose result is unclear, leaves its cell `unknown`; it is never inferred from a fixture.

### Agent-driven probes (Claude Code, Codex)

`scripts/hook-qualification/probes/cli.mjs` runs the Claude Code and Codex probes with no user step, so they can be repeated at every harness version. Each run starts a real session of the installed harness, interactive in a private tmux server or, with `--mode print`, as the probe's `-p` turns through the print driver, with a scratch home, an environment built key by key with no credential, and a loopback stand-in for the model service: `stub-model.mjs` (Anthropic Messages) for Claude Code, `scripts/codex-question/provider.mjs` (Responses) for Codex. It writes relay's own installer bindings (`planHooks` from the relay checkout under test) and a schema-3 subscriber file naming `probes/subscriber.mjs`. Codex loads that scratch `hooks.json` with `--dangerously-bypass-hook-trust`, which applies to that invocation only and persists no trust. No model charge is incurred and no host hook, setting, `PATH` entry or service changes. The runner refuses to start unless only the loopback interface is visible, so run it in an unshared network namespace:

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

`--relay` names the relay checkout under test (default: this one) and `--harness-bin` an exact harness binary (default: the one on `PATH`). Each run directory is new and private (`probe.json` with the harness version, the relay commit and the probe tool's commit, the subscriber config, request bodies, subscriber envelopes, native payloads, pane snapshots, process lifetimes, kills, survivors and `relay reap` output) and holds raw transcript material: keep it in task scratch, never in the repository. `verdict.json` and the printed verdict name each check. A run fails when the relay runtime files (`bin`, `src`, `package.json`) have uncommitted changes, when a probe subscriber, relay hook process or model stand-in of the run survives the session, or when `relay reap` reports a `CLEANUP_INCIDENT`. When the driver itself fails (a turn that exits non-zero, a wait that runs out), `run` exits 2 without a `verdict.json` and records the reason in `driver-failure.json`, so judging the directory again with `verdict` fails its `driver` check. The harness itself is ended by stopping its private tmux server and is not part of the survivor check. The `delivery`, `stop-retry`, `outer-timeout` and `outer-kill` probes of both harnesses have print-mode programs (`cli.mjs list` names them); `schedule` and Codex `context-bytes` run interactive only. A Codex print program runs its turns through the `codex exec` driver above: it asks for a separate escalated command (which exec rejects, eliciting `PermissionRequest`) before running the allowed and denied commands unescalated, and the parent waits on its spawned child.

| Probe | What it drives | What the verdict checks |
| --- | --- | --- |
| `delivery` | A 10,000-character notice on every SessionStart and UserPromptSubmit, guards that deny a marked prompt and a marked Bash command (the Bash guard allows every other command with a 10,000-character context), and one observer on every installer kind. The session approves one tool call (in Codex print mode, `codex exec` instead rejects a separate escalated request and the allowed command runs unescalated), ends a turn, sends the blocked prompt and, for Codex, spawns a subagent; Claude Code also waits for the idle notification and fails one request. | Each context reached a model request intact (its length is the delivered `contextLimit` evidence); the blocked prompt reached no request; the allowed command ran, the denied one did not, and the deny reason reached the model; every expected kind reached the observer. |
| `stop-retry` | A Stop guard (and on Codex a SubagentStop guard) whose command is missing, so relay refuses the first stop (`EXECUTABLE_NOT_FOUND`), beside a native recorder. | The native payloads show `stop_hook_active` false then true for each turn, the refusal reached the next model request, and the session ended with no loop. SubagentStop is proved by its own entry, never by Stop's. |
| `outer-timeout` | A hanging subscriber (30 s, `timeoutMs` 15000) on every route, with every relay entry's harness `timeout` lowered to 3 s. | Every route dispatched; the harness behaviour on the unreplied hook (whether the guarded tool call ran); no subscriber lived past the bound; nothing survived and reap reported no incident. |
| `outer-kill` | The same subscribers; a watcher sends `SIGTERM` to every relay hook process of the run once it is 1 s old. | As `outer-timeout`, plus the kills delivered. |
| `context-bytes` (Codex) | A 10,000-character SessionStart notice and a 5,000-character UserPromptSubmit notice in a two-byte script. | Whether each context reached the model intact or as the harness's preview naming a saved file; Codex counts context in UTF-8 bytes, so this bounds the native `contextLimit` for non-ASCII text. |
| `schedule` | Two native hooks per event, each sleeping 2 s and logging its start and end, with no relay entry. | Whether the harness runs matching hooks in parallel or serially (the judge's `schedules` kind), per dispatch and event. |

The outer-failure result is the behaviour observed, not relay's fallback. A failed containment check is a finding against the route, recorded with its owner; do not rerun until it passes.

A contract run judges each route's `outerFailure` cell from that route's own event (each Claude Code Notification matcher is its own), not from the run-wide containment and `cleanup` checks, which still decide the probe's verdict:

- An event is **exercised** by an outer probe when one of its hanging subscribers ran, and for `outer-kill` when a kill also reached the event. An event that neither probe dispatched, or that only a non-hanging subscriber saw (Codex `SessionEnd`, whose observer returns at once), is `unknown`: nothing had to be contained.
- An exercised event is `drift` when one of its subscribers outlived the bound, survived the session or left a `relay reap` incident. Subscriber records, process lifetimes and survivors join by PID, and a reap incident joins through its child record in the run's scratch state. A survivor, incident or over-bound lifetime that joins to no event (no subscriber record, or one whose input did not parse) makes every exercised event `drift`.
- Otherwise the event is `unknown` when evidence is missing (the survivor scan, `relay reap` or the lifetimes did not record, `relay reap` left a child record it neither removed nor reported, a hanging subscriber has no lifetime, or a lifetime within the bound has no subscriber record), and `passed` only when both probes exercised and contained it.

The verdict records these figures under `findings.outerFailure.events`, and each cell's evidence cites them.

### agy probes

The same `probes/cli.mjs` runs the agy probes with `--harness agy`. The four probes the contract run uses (`delivery`, `stop-retry`, `outer-timeout`, `outer-kill`) also have a print program (`--mode print`); the others are refused in print mode. The interactive probes have run live against agy 1.6.2 and the print programs against 1.6.3; **Values a new version can change** below lists what to check first when a later one fails.

**Host-use grant.** No live agy is launched, whether a probe, a selection pilot or a contract run, without the user's separate, bounded host-use grant, asked for at that moment. The grant names the exact binary by its sha256 (the value the contract run takes as `--expect-binary-sha256`), each pilot, the counted contract run and the retry allowance. The tools, their tests and the proposed standing grant under [Timer units](#timer-units) do not grant it. The probe CLI and the selection run record the binary's path, sha256 and version in `probe.json` (`binary`) but do not compare them with the grant: check that digest against the granted one before relying on a pilot. The contract run enforces it.

**Binary.** The binary is `--harness-bin`, else `$AGY_BIN`, else `~/.local/share/agy/agy`, the binary hq's launcher execs. `PATH` is never searched, because `agy` there is hq's launcher script, which can call host policy and budgeting tools; a file that is not an ELF executable is refused. The host environment is read only to find the binary.

**Isolation.** Each run has the probe CLI's existing guarantees: it refuses unless only the loopback interface is visible, drives agy in a private tmux server, keeps relay state inside the run directory and checks for survivors and runs `relay reap` at the end. In addition:

- The scratch `HOME` is the run's `home` directory and holds only agy's settings and first-run state under `~/.gemini/antigravity-cli/` and the probe's hooks file at `~/.gemini/config/hooks.json`, in agy's one-group shape. `settings.json` selects the Gemini provider, trusts the run's work directory and makes agy ask before every command (its default `auto` mode may not); `cache/onboarding.json` marks the first-run wizard done, which would otherwise take the probe's prompt. The host's own `~/.gemini` is never read.
- The environment is exactly `PATH=/usr/bin:/bin`, `HOME`, `LANG`, `TERM`, `RELAY_STATE_DIR`, a fixed fake `GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL`, so no credential, D-Bus address, `XDG_RUNTIME_DIR` or keyring is visible.
- The model service is a loopback Gemini stand-in, `probes/gemini-stub.mjs`, on 127.0.0.1. It serves only `POST /v1beta/models/<model>:streamGenerateContent` as server-sent events and answers 404 to anything else, logging it. Every request body is saved under `requests/`. A request that declares a tool counts as a main request; any other, such as the title call, is auxiliary and kept out of the counts. The model's name decides nothing. No model charge can arise.
- In print mode no tmux server runs. Each turn is one process, `agy -p PROMPT --output-format json`, with standard input closed, and a later turn adds `--conversation ID` with the first turn's id. The driver writes the timeline's turn line before each process and keeps agy's JSON envelope (`result-N.json`) and stderr (`stderr-N.log`). A turn that exits non-zero, names no `conversation_id` or resumes into another conversation fails the run. The outer probes keep watching for 6 s (timeout) or 3 s (kill) after agy exits, past the containment bound. On agy 1.6.3 a resumed print turn fired no second SessionStart.
- The hooks agy runs, the registry snapshot, `relay reap` and the child-record scan all read the same `RELAY_STATE_DIR`, which `probe.json` records as `stateDir`.

**Relay entries.** Each probe's hooks file holds relay's SessionStart and Stop bindings with no matcher, each running the relay command `planHooks` writes for agy (relay's `hook --harness agy --outer-ms N --subscribers FILE EVENT`), moved into agy's entry shape, plus any native entries after them in the same group. A probe whose verdict reads relay's reply runs that command behind the capture shim, `probes/agy-capture.mjs`, which records each hook's stdin, reply, stderr and exit status under `capture/` and writes start and end lines to the run's `timeline.jsonl`, shared with the stand-in, so hook and model events are ordered. The outer probes and `preinvocation` run the `planHooks` command directly, so agy's timeout and the watcher's signal reach relay itself; `schedule` has no relay entry.

```sh
umask 077
for PROBE in delivery stop-retry stop-fail-open stop-wake cancel outer-timeout outer-kill schedule preinvocation; do
  bwrap --dev-bind / / --unshare-net --die-with-parent \
    node scripts/hook-qualification/probes/cli.mjs run --harness agy --probe "$PROBE" \
      --output "$RUNS/agy-$PROBE" --relay "$RELAY_CHECKOUT" --harness-bin "$AGY_BINARY"
done
node scripts/hook-qualification/probes/cli.mjs verdict "$RUNS"/agy-*
```

| Probe | Relay command | What it drives | What the verdict checks |
| --- | --- | --- | --- |
| `delivery` | capture shim | A 10,000-character SessionStart notice, a Stop guard that always allows and an observer on both kinds, over one turn. | The notice reached the first main request intact (its length is the delivered `contextLimit` evidence); both kinds reached the observer; every Stop reply was empty stdout with exit `0`, nothing re-fired and no main request followed the last Stop; the registry row `agy:<conversationId>` exists for agy. |
| `stop-retry` | capture shim | A Stop guard that denies each first Stop (`executionNum` 0) with a reason `relay addressed get <ID>` carrying a fresh ID per denial, beside a native Stop recorder that replies with empty stdout, over two turns in one conversation. | One `retry Stop` check over both turns: each denial's marker was absent from every earlier main request and present in the immediately following one; Stop re-fired at `executionNum` 1 and was allowed, with exactly two Stops in the turn; the recorder, listed after relay, saw the re-fire; one conversation throughout. Whether the recorder also ran on the denied Stop is a fact (`laterHookOnDenial`): agy 1.6.2 skips the hooks after one that replies `continue`. |
| `stop-fail-open` | capture shim | One turn per phase: the Stop guard's command is missing; the guard hangs past its 5 s `timeoutMs`; the guard denies once with an exact reason. | For the missing and timed-out guard, relay replied with empty stdout, exit `0` and a diagnostic on stderr, agy did not continue and Stop did not re-fire. For the denial, agy continued with the exact reason within 60 s. |
| `stop-wake` | capture shim | One turn whose 10 s background `run_command` (approved once) leaves the turn busy; the guard denies only the wake Stop. | Stop arrived with `fullyIdle` false, then a wake Stop with `fullyIdle` true. Whether the denial continued the woken turn is recorded as a fact. |
| `cancel` | capture shim | Escape while a main response is held, then Escape while a `run_command` runs; each phase watches 15 s for Stop. | Per phase, whether Stop arrived and its `terminationReason`, `executionNum` and `fullyIdle`. No Stop is a recorded fact; the check fails only when no Escape was sent. |
| `outer-timeout` | direct | A hanging subscriber (30 s, `timeoutMs` 15000) as a SessionStart notice and a Stop guard, with each relay entry's handler `timeout` lowered to 3 s. | What agy did with the unreplied hook, per event (the next main request and its delay, or none); no subscriber lived past 5 s; nothing survived and reap reported no incident. |
| `outer-kill` | direct | The same subscribers; a watcher sends `SIGTERM` to each relay hook process once it is 1 s old. | As `outer-timeout`, with a 3 s bound, plus the kills delivered. A kill counts for an event only when it reached the relay hook process. |
| `schedule` | none | Two native hooks per event (SessionStart, Stop), each sleeping 2 s, with no relay entry. | Parallel or serial, per event. A mixed result is valid evidence; the check fails only when an event has no dispatch or one that cannot be read. |
| `preinvocation` | direct | A native `PreInvocation` recorder replying with a fresh marker through `injectSteps` on every model call, over one turn with one `run_command` call, beside a relay observer. | Records whether `PreInvocation` fired before every main request (`invocationNum`, `initialNumSteps`), whether each marker reached the request it preceded or a later one, and whether earlier markers persisted. It fails only on more than one conversation, a main request whose text was not logged, or no main request. |

The contract run uses `delivery`, `stop-retry`, `outer-timeout` and `outer-kill` (see [agy contract run](#agy-contract-run)). `stop-retry` supplies the Stop guard's `liveDelivery` and `nativeReply`, since `retryFlag` is `not-applicable` on agy. `stop-fail-open`, `stop-wake`, `cancel` and `preinvocation` record facts and fill no contract cell. `schedule` gates only the latency measurement: its per-event kinds go into the frozen manifests and `workload.json`'s `schedules.agy`.

Before a counted contract run, run the selection program and its decode as pilots on the same binary, under the same grant:

```sh
bwrap --dev-bind / / --unshare-net --die-with-parent \
  node scripts/hook-qualification/selection.mjs run --harness agy --settings SAVED_AGY_HOOKS \
    --output "$RUNS/agy-selection" --side candidate --mode interactive --relay "$RELAY_CHECKOUT" --harness-bin "$AGY_BINARY"
node scripts/hook-qualification/selection.mjs verdict --harness agy "$RUNS/agy-selection"
node scripts/hook-qualification/decode.mjs --candidate "$RELAY_CHECKOUT" --workload scripts/hook-qualification/workload.json \
  --live "$RUNS/agy-selection" --version V --mode interactive scripts/hook-qualification/agy-route-templates.json > decode-live-agy.json
```

`selection.mjs run --harness agy` takes `--mode interactive` or `print` (give decode the same mode) and no `--program` or `--sleep`, refuses unless only loopback is visible, and writes `conversations.json` (each conversation's window and `conversationId`) only once the session ends; the agy verdict takes no `--route`, `--version`, `--mode` or `--sleep`. These are the same steps the contract run takes for its selection and decode cells.

**Values a new version can change.** All were observed on agy 1.6.2, print mode on 1.6.3. A wrong value is meant to fail the affected check or stop the run rather than pass it.

- agy reads its base URL from `GOOGLE_GEMINI_BASE_URL`. If it reaches anything other than the stand-in, or refuses to start without a sign-in, the run fails.
- The first-run state in `cache/onboarding.json`, the `trustedWorkspaces` setting, and that agent requests declare tools while the title call declares none.
- Print mode: the `-p`, `--output-format json` and `--conversation` flags, and `conversation_id` in the JSON envelope.
- The TUI: ready means any drawn pane after a 2 s settle, `/quit` ends the session, and the `run_command` approval prompt reads `Run this command?` and is accepted with Enter.
- `run_command`'s argument names (`CommandLine`, `WaitMsBeforeAsync`, `toolSummary`) and its background behaviour with `WaitMsBeforeAsync` 500.
- Turn timing: a turn is complete once a Stop's end has been followed by 10 s with no hook or model event, within 60 s.
- `/new` starts a new conversation whose first prompt fires SessionStart.
- The `PreInvocation` reply shape, `injectSteps[].systemMessage.systemMessage`. A message injected right after a tool call reaches the model inside that tool result's `output`.
- The payloads in `agy-route-templates.json`, which are agy 1.4.12's recorded fields, including `workspacePaths[0]` as the working directory. 1.6.2 also sends `cwd` and `rootConversationId`, and `continuationActive` on Stop.
- `--version` output names the version as its first dotted number. The contract run's pin and the probe's recorded version both take that number with one parser (live.mjs `versionIn`), so a pre-release suffix such as `1.6.1-rc.1` records as `1.6.1`.

### Manual probes

These remain ordinary human-driven interactive sessions under the host-use grant that applies at the time.

1. **agy injectSteps.** With the agy settings generator's SessionStart and PreInvocation routes and a notice marker, start a session and confirm the marker arrives as an injected system message; then run a second turn and confirm it is not repeated where the route should deliver once.
   The agy `delivery` probe now covers first-request delivery: a SessionStart notice reaching the first main model request intact (and `preinvocation` records whether a `PreInvocation` reply reaches the request it precedes). The second turn's non-repeat stays manual.
2. **agy multi-turn reset and wake.** Over several turns, with relay's agy Stop route installed through the generator, confirm `fullyIdle` and `executionNum` transitions reach relay's registry row as the native fields say, and that a wake after idle resumes the same conversation's row rather than creating another.
   The agy probes now cover the transitions as the native payloads carry them: `stop-retry` shows `executionNum` 0 then 1 on a continued Stop, and `stop-wake` shows `fullyIdle` false then true across a wake (`cancel` records both after an Escape). The registry row after a wake stays manual.
3. **Claude task provenance (Claude Code).** Launch from an empty scratch project with no ancestor `.claude` settings and no managed settings: `claude --setting-sources project,local --settings "$SCRATCH_SETTINGS"`, where the scratch settings hold only relay's SessionStart and PostModelSwitch routes (`node <checkout>/bin/relay.js hook --harness claude-code --subscribers <0600 file in a 0700 dir> <EVENT>`, with `RELAY_STATE_DIR` set to a private 0700 directory). Unset `TASKS_AGENT` and `TASKS_MODEL` in the launching shell. `/hooks` lists only user, project, local and plugin hooks, so it shows `0 with hooks` here: that proves no other provenance writer (such as ops `claude-provenance`) is loaded, while the private registry entry for the session proves relay's SessionStart route ran. Then run `printf '%s|%s|%s\n' "$TASKS_AGENT" "$TASKS_MODEL" "$CLAUDE_CODE_SESSION_ID"`, switch with `/model`, and run it again. Passed when the first shows `claude-code/<startup model>`, the second the new model with the same session ID, the session's env file (`~/.claude/session-env/<session>/sessionstart-hook-*.sh`) holds exactly one relay reader stanza and was not rewritten by the switch, and the scratchpad `tasks-model` (mode 0600) holds the new model. `CLAUDE_ENV_FILE` is visible to hooks, not to Bash commands. Observed on Claude Code 2.1.325, Linux, relay `8a46457a`.

Record each probe's outcome on the contract cell it proves, citing the transcript or record, and keep the raw transcript out of the repository.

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
HQ donor composition, a production rollback, release latency, or an idle wake.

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
