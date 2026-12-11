# Test execution policy

Type: guide; document types 1.

Relay's registered pre-release stage skips routine broad local tests by
default. The original switch to hosted broad verification followed a run on
Node 22 and 26. Each job passed all 784 tests with zero reported skips and zero
excluded modules. [Accepted hosted run](https://github.com/khughitt/relay/actions/runs/41063297144)

Use `just test-one <file>` or `just test-one --test-name-pattern '<regex>' <file>`
while implementing. Arguments pass intact to Node, including any runner flags
placed before the file paths. Fast and full targets both run the entire npm test
script, with at most four test files running concurrently and a 60-second Node
test timeout. The Darwin probe's D2 suite uses the same limits for its explicit
file list. On Node 26, a handle left open after a test has passed can still keep
the process alive.

A valid `.tt.toml` at the invoking checkout's Git root overrides the stage
default. Without that file, the test wrapper uses the registered stage reported
by `tasks where`. A detached records directory can declare the project's stage.
The override file belongs at the code checkout's Git root.

The pre-release default skips `test` and `test-fast`. `check-code`, focused tests
and mandatory hygiene still run. An invalid policy file or an invalid stage
needed to resolve the default produces an error. A recorded skip has null
outcomes and counts as neither a test pass nor a timing sample.

`just check-hygiene` runs ops-check, ops-docs check, and tasks check. `just check-code`
runs strict TypeScript checking for the runtime, `tests/types` contracts and selected
integration, qualification, test and script files. [`tsconfig.json`](../tsconfig.json)
names the checked roots and records the remaining omissions and their follow-up.
`just check` composes both. `just gate` adds the full suite. Both hooks always run hygiene
and then `check-code` before requesting broad children. Their timing series now covers
hygiene only; compare neither with historical whole-hook timings nor with suite duration.

`just test-full` forces a deliberate full suite through TT_FORCE=1. `just check`
runs the whole check chain without force. Forced failure remains a failure.
Hosted workflows must explicitly set TT_FORCE=1 for all nested invocations;
a hosted broad skip without force is a configuration error.

Hosted verification uses standard Ubuntu 24.04 runners on Node 22 and
26, once per branch push with superseded runs cancelled, plus manual dispatch.
The pinned setup installs attr, lsof and util-linux; just is copied into /usr/bin
so tests with a system-only PATH can find it. Checkout keeps no token in Git
configuration. Both jobs force nested verification with TT_FORCE=1.

Tags and other remotes have no declared automatic coverage. An uncovered push
warns under policy-off and does not silently restore local broad testing.
Cancelled, missing, failed or empty runs are unverified.

Hosted hygiene runs ops-check via `just ci-check-hygiene`; detached tasks check
is omitted and remains mandatory locally. No private records are fetched. Linux
runs include Darwin fixtures, but do not establish live Darwin process behavior
or live Claude, Codex or OpenCode acceptance. Preserve and report all additional
skips and module omissions per runtime before accepting coverage.

One generated terminal-HUP case differs from the 785-test local suite: the
existing probe fixture loop deduplicates /bin/sh and Dash realpaths. Ubuntu's
/bin/sh is Dash, so the hosted suite runs only the Dash case; this development
host also runs Bash. No module is excluded. Bash-specific HUP behavior remains
locally covered rather than routinely verified by this hosted workflow.

The hosted namespace setup deliberately sets only
kernel.apparmor_restrict_unprivileged_userns=0 within each disposable VM, then
requires the real unprivileged PID-namespace preflight. This increases kernel
attack surface for the VM's lifetime to retain that test. It writes no persistent
sysctl configuration and must never be run on development or self-hosted machines.
The initial hosted setup and bounded activation pushes were explicitly approved;
additional publishing or hosted invocations outside that grant need authorization.

To restore routine broad tests while relay is pre-release, add a `.tt.toml`
override at the checkout root with `automatic_broad = true` and
`broad_targets = ["test", "test-fast"]`. Record the
landed enabled revision/time on the adoption task; old timing samples do not
establish a fresh latency failure. Disabled obligations are retired explicitly,
never reported as performance-verified.
