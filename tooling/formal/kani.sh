#!/bin/sh
set -eu
PATH="$PATH:${CARGO_HOME:-$HOME/.cargo}/bin"
export RUSTFLAGS="${RUSTFLAGS:---cap-lints=warn}"
cd "$(dirname "$0")/../.."

exec python3 - "$@" <<'PY'
from collections import Counter
from pathlib import Path
import os
import re
import subprocess
import sys

lists = {}
for path in sorted(Path("tooling/formal/kani").glob("*.txt")):
    lines = (line.strip() for line in path.read_text().splitlines())
    lists[path.stem] = [line for line in lines if line and not line.startswith("#")]
    if not lists[path.stem]:
        sys.exit(f"Empty Kani list: {path}")

listed = Counter(f"{crate}::{name}" for crate, names in lists.items() for name in names)
proofs = Counter()
for path in Path("crates").rglob("*.rs"):
    if "target" in path.parts or "fuzz" in path.parts:
        continue
    source = path.read_text()
    for proof in re.finditer(r"(?m)^\s*#\[kani::proof\]", source):
        function = re.match(r"(?:\s*#\[[^\]]+\])*\s*fn\s+(\w+)\s*\(", source[proof.end():])
        if not function:
            sys.exit(f"Unrecognized Kani proof in {path}")
        module = path.with_suffix("").parts[2:]
        if module[0] == "src":
            module = module[1:]
        if module[-1] in ("lib", "main", "mod"):
            module = module[:-1]
        proofs["::".join((path.parts[1], *module, "proofs", function[1]))] += 1

for name in sorted(proofs.keys() | listed.keys()):
    if proofs[name] != 1 or listed[name] != 1:
        sys.exit(f"Kani inventory mismatch: {name} ({proofs[name]} proofs, {listed[name]} entries)")
inventory_only = sys.argv[1:] == ["--inventory-only"]
selected = dict.fromkeys(sys.argv[1:]) or lists
if not proofs or (not inventory_only and selected.keys() - lists.keys()):
    sys.exit(f"Empty or invalid Kani selection: {sys.argv[1:]}")
print(f"Kani inventory: {len(proofs)} proofs matched", flush=True)

if inventory_only:
    sys.exit(0)

covers = 0
for crate in selected:
    args = ["cargo-kani", "-Z", "stubbing", "-j", os.getenv("KANI_JOBS", "2"), "--output-format=terse", "--exact"]
    if crate == "vision":
        args.extend(["--features", "wasm"])
    if crate == "trace":
        args.extend(["--features", "record"])
    for name in lists[crate]:
        args.extend(["--harness", name])
    with subprocess.Popen(args, cwd=Path("crates", crate), stdout=subprocess.PIPE, text=True) as run:
        covered = 0
        for line in run.stdout:
            print(line, end="", flush=True)
            result = re.search(r"(\d+) of (\d+) cover properties satisfied", line)
            if result and result[1] == result[2] and int(result[1]) > 0:
                covered += 1
                covers += int(result[1])
        if run.wait():
            sys.exit(run.returncode)
        if covered != len(lists[crate]):
            sys.exit(f"{crate}: only {covered} of {len(lists[crate])} harnesses fully covered")
print(f"Kani: {covers} cover properties satisfied")
PY
