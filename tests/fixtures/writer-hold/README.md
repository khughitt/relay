# Writer-hold verifier exchange

The four schema-1 cases illustrate the evidence semantics shared with HQ.
Each reply echoes the complete request. The digest is SHA-256 of UTF-8 compact
JSON with the property order shown. The request pins the exact incarnation,
purpose, host, scope, configuration, membership revision and lifecycle revision.
The caller of the Relay socket supplies neither the reply nor its digest.

The cases are successive observations for one covered writer. The partial row
has no recipient receipt or decision and an entry fence alone. Before the
quiescent observation the recipient acknowledged and accepted, and Tasks
verified every claim parked with the request ID. No other writers or gaps are
present in that case. A higher observation revision reports a lost guard. The
final observation follows a separate explicit close and confirms discharge of
only that hold at lifecycle revision 2. Completed parks survive discharge.

## Joint proof

`tests/serve/writer-hold-proof.test.js` runs these exchanges, then the whole strong-hold
lifecycle, against HQ's real guard, verifier and `hq quiesce` and the real Tasks CLI, on a
disposable host (`disposable-host.js`). Each writer is a `session.py` process in its own
transient user scope, named as its harness, running its hooks, tools and CLI calls as its own
children; the local user is a `session.py` process detached from the caller's process tree. It
needs `systemd-run --user`, Python 3 and an HQ tree, and is skipped unless both variables are set:

```sh
git -C <hq> archive <commit> | tar -x -C <hq-tree>
RELAY_PROOF_HQ=<hq-tree> RELAY_PROOF_HQ_REVISION=<commit> RELAY_PROOF_TASKS=$(command -v tasks) \
  RELAY_PROOF_REPORT=<receipt.json> just test-one tests/serve/writer-hold-proof.test.js
```

The receipt records each case's row, claim and aggregate evidence before and after, every
hold's qualification, and the gaps the run cannot close. It arranges its own qualification
files, so it shows the protocol, not a qualified harness; nothing it does is live.
