# Darwin live probe

Type: operator guide; document types 1.

The physical Darwin validation that installing relay hooks on a Mac requires, run from a bundle on a Mac. It does not gate the release: v0.1.0 published on Linux evidence ([release.md](release.md)).

## Procedure

1. On the Linux host, from a clean relay checkout:
   `just darwin-bundle`, then `just darwin-bundle-check dist/relay-darwin-probe-<sha>.tar.gz`.
2. Copy the tarball to the Mac. There: `tar xzf relay-darwin-probe-<sha>.tar.gz && cd relay-darwin-probe-<sha> && ./run`.
   Prerequisites: Node >= 22, the Xcode Command Line Tools (they provide the `cc` that builds the probe's constructed harness parents), python3 >= 3.11.
3. Copy `relay-darwin-results-<stamp>.tar.gz` back and run `just darwin-judge <tarball>`.
   Copy the appended `## Attempt <ts> — <platform>` section from `docs/runbooks/darwin-probe.md` into `records relay/docs/notes/2026-09-25-darwin-probe-attempts.md`, archive `docs/runbooks/darwin-evidence.json` in `records` (under `records relay/docs/runbooks/darwin-evidence.json` or attached to the probe task), and restore the clean working tree before committing (`git checkout -- docs/runbooks/darwin-probe.md && rm -f docs/runbooks/darwin-evidence.json`).

The probe drives no live Claude Code or Codex session (D9 only samples sessions the user opens). Its former D7 stage drove one through ops's command guard, which ops retired (ops-47f5dc); with it went the only live evidence that relay resolves a real hook to its own session (the cutover rows' identity proof) and the live hook-ancestry width check D7w, leaving D4's constructed chain as the width check. Results schema 2 has no D7 stage, no D7w check and no claude-code or codex cutover row. Judge schema-1 results with the relay commit that built their bundle.

D1 checks the packaged pi binding. D2 includes the forward and pi suites. D8 passes the fleet’s private subscriber file to JSON reap in a minimal environment, then checks a separate installed guard. The launchd path is the sole cutover verdict. Use the original bundle revision to judge earlier runs that included the retired plugin.

## Attempts
