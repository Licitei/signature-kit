#!/bin/sh
set -eu
PATH="$PATH:${CARGO_HOME:-$HOME/.cargo}/bin"
root=$(cd "$(dirname "$0")/../.." && pwd)

prove() {
  crate=$1
  shift
  set --
  while IFS= read -r harness || [ -n "$harness" ]; do
    case "$harness" in "" | \#*) continue ;; esac
    set -- "$@" --harness "$harness"
  done <"$root/tooling/formal/kani/$crate.txt"
  (cd "$root/crates/$crate" && RUSTFLAGS="${RUSTFLAGS:---cap-lints=warn}" \
    cargo-kani -Z stubbing -j "${KANI_JOBS:-4}" --output-format=terse --exact "$@")
}

matched=0
for list in "$root"/tooling/formal/kani/*.txt; do
  crate=$(basename "$list" .txt)
  if [ "$#" -eq 0 ] || [ "$1" = "$crate" ]; then
    matched=1
    prove "$crate"
  fi
done

if [ "$#" -gt 0 ] && [ "$matched" -eq 0 ]; then
  echo "Unknown Kani crate list: $1" >&2
  exit 1
fi
