#!/bin/sh
set -eu
PATH="$PATH:$HOME/.cargo/bin"
root=$(cd "$(dirname "$0")/../.." && pwd)

prove() {
  crate=$1
  shift
  set --
  while IFS= read -r harness; do
    case "$harness" in "" | \#*) continue ;; esac
    set -- "$@" --harness "$harness"
  done <"$root/tooling/formal/kani/$crate.txt"
  (cd "$root/crates/$crate" && RUSTFLAGS="${RUSTFLAGS:---cap-lints=warn}" \
    cargo-kani -Z stubbing -j "${KANI_JOBS:-4}" --output-format=terse --exact "$@")
}

for list in "$root"/tooling/formal/kani/*.txt; do
  crate=$(basename "$list" .txt)
  if [ "$#" -eq 0 ] || [ "$1" = "$crate" ]; then
    prove "$crate"
  fi
done
