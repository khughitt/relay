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

`tests/serve/writer-hold-proof.test.js` runs these exchanges against real HQ and Tasks tools; its
header says how to run it.
