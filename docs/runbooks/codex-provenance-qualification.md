# Codex provenance qualification

Type: operator guide; document types 1.

Checks that `relay model --harness codex` and `tasks` never stamp a call from an
earlier turn with a newer turn's model
([Task provenance](../adapters.md#task-provenance)). Run it when the installed
Codex version changes, beside `scripts/codex-model-acceptance/run exec`, which does
not drive these cases.

| Case | Situation |
| --- | --- |
| `item-7` | A shell started in one turn is used after the next turn begins. |
| `item-9` | The same under the workspace-write sandbox with a model switch: the old shell's child is adopted by the sandbox helper. |
| `item-9-tui` | The adoption cross-check in the TUI, without a switch. |

Every case runs the real Codex binary in a private `HOME`, `CODEX_HOME` and
`XDG_STATE_HOME` against a local scripted provider on the loopback interface: no
model charges, no live settings, no desktop. The TUI case uses a private terminal.
Linux only; needs Node >=22, Python 3.11 or later, an installed `codex` and the
`tasks` build whose stamping you are checking.

## Inputs

Run from the relay checkout under test; its `bin/relay.js` is the resolver each
case calls.

```sh
umask 077
OUT=$(mktemp -d)
BIN=$(readlink -f "$(command -v codex)")
VERSION=$("$BIN" --version | awk '{print $2}')
SHA=$(sha256sum "$BIN" | awk '{print $1}')
SIZE=$(stat -c %s "$BIN")
TASKS=$(readlink -f "$(command -v tasks)")
```

The sandboxed cases run under a copy of your own Codex permission policy. Project
it from the live config; only these keys are read:

```sh
python3 -I - "${CODEX_HOME:-$HOME/.codex}/config.toml" >"$OUT/policy.json" <<'EOF'
import json, sys, tomllib

with open(sys.argv[1], 'rb') as f:
    config = tomllib.load(f)
keys = ('approval_policy', 'approvals_reviewer', 'default_permissions', 'sandbox_mode')
json.dump({'personal': {
    'keys': {k: {'explicit': k in config, 'value': config.get(k)} for k in keys},
    'permissions': config['permissions'],
    'features': config.get('features', {}),
    'shell_environment_policy': config.get('shell_environment_policy', {}),
}}, sys.stdout, indent=1)
EOF
```

Path grants in the policy are remapped to empty fixture directories inside each
case. `policy.json` and the receipts repeat `shell_environment_policy.set`, so
check it holds no credential before copying any of them elsewhere.

## Run

```sh
node scripts/provenance-probe/index.mjs \
  --bin "$BIN" --version "$VERSION" --sha256 "$SHA" --size "$SIZE" \
  --code-root "$PWD" --out "$OUT" --policy "$OUT/policy.json" \
  --relay "$PWD/bin/relay.js" --tasks "$TASKS" \
  --case item-7 --case item-9 --case item-9-tui
```

It prints one JSON line. **Read each case's `status`:** the run reports `settled`
and exits `0` once every case has a verdict, including `failed` and
`unsupported`. All three cases must be `passed`.

| Case status | Meaning | Next |
| --- | --- | --- |
| `passed` | The old call stayed unverified and, for `item-7` and `item-9`, `tasks` recorded bare `codex` with the warning. | Record the Codex version, relay commit, `tasks --version` and verdicts. |
| `failed` | A wrong stamp or answer. | File a defect against `relay model` or `tasks`. |
| `unsupported` | The adoption was not observed, so the claim is unproved at this version. | File it; do not count it as passed. |
| `incomplete` (run exits `3`) | The case could not be judged, for example a timing margin was too short. | Rerun the same command with `--resume`; inspect the receipt if it repeats. |

Each case's `receipt.json` and observation are in `$OUT/<case>-<uuid>/`. `--resume`
reruns only unsettled cases and refuses if any input changed. A `failed` receipt
blocks resume: use a fresh `OUT` after fixing the cause.

## Full matrix

Drop the `--case` options to run all nine items. One invocation runs at most six
cases, so repeat it with `--resume` until the run reports `settled`. The
`item-1-base-relay` case also needs a relay that predates `source.nearest`:

```sh
mkdir "$OUT/base-relay"
git archive 5537ead67def57e5f23d28d772a272dd09234631 | tar -x -C "$OUT/base-relay"
```

Add `--base-relay "$OUT/base-relay/bin/relay.js"` to the run command. Item 8 and
the sandboxed variant of item 4 are known limits: they settle as `passed` or
`recorded` with the observed answer in the receipt.
