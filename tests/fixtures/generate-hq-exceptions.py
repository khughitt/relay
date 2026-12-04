"""Regenerate the relay-only test subset from committed HQ bytes."""
import argparse
from base64 import b64encode
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import tomllib

ROOT = "tools/fixtures/harness-evidence/"
DESTINATION = Path(__file__).with_name("hq-exceptions.json")


def subset(checkout, revision):
    if not re.fullmatch("[0-9a-f]{40}", revision):
        raise ValueError("supply a full HQ commit id")
    env = {"PATH": os.defpath, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}

    def blob(path):
        return subprocess.check_output(["git", "-C", checkout, "show", revision + ":" + path], env=env)

    catalogue = blob(ROOT + "CATALOGUE.toml")
    manifest = tomllib.loads(catalogue.decode())["relay_exceptions"]
    raw = blob(ROOT + manifest)
    cases = json.loads(raw)
    view = json.loads(blob("tools/harness_evidence/capabilities.json"))
    hashes = view["built_from"]["index_samples"]
    digest = sha256(raw).hexdigest()
    if hashes[manifest] != digest:
        raise ValueError("HQ capability view disagrees with its exception catalogue")
    files = {}
    for name in sorted({c["path"] for c in cases}):
        data = blob(ROOT + name)
        file_hash = sha256(data).hexdigest()
        if hashes[name] != file_hash:
            raise ValueError(f"HQ capability view disagrees with {name}")
        files[name] = {"sha256": file_hash, "base64": b64encode(data).decode("ascii")}
    return {"hqRevision": revision, "catalogueSha256": sha256(catalogue).hexdigest(),
            "exceptionsSha256": digest, "cases": cases, "files": files}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    parser.add_argument("revision")
    parser.add_argument("--check", action="store_true", help="compare the checked-in bytes")
    args = parser.parse_args()
    output = (json.dumps(subset(args.checkout, args.revision), indent=2) + "\n").encode()
    if args.check:
        if DESTINATION.read_bytes() != output:
            raise SystemExit("relay test subset differs from the HQ revision")
    else:
        DESTINATION.write_bytes(output)
