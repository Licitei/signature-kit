#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "usage: wasm-cache.sh restore|store <cache-dir> <key> <out-dir> <file>..." >&2
  exit 2
}

[[ $# -ge 5 ]] || usage
ACTION="$1"
CACHE_DIR="$2"
KEY="$3"
OUT_DIR="$4"
shift 4
ENTRY="$CACHE_DIR/$KEY"

case "$ACTION" in
  restore)
    [[ -f "$ENTRY/.ok" ]] || exit 1
    touch "$ENTRY"
    mkdir -p "$OUT_DIR"
    for name in "$@"; do
      cp "$ENTRY/$name" "$OUT_DIR/.$name.$$"
      mv -f "$OUT_DIR/.$name.$$" "$OUT_DIR/$name"
    done
    ;;
  store)
    [[ -f "$ENTRY/.ok" ]] && exit 0
    mkdir -p "$CACHE_DIR"
    STAGING="$(mktemp -d "$CACHE_DIR/.$KEY.XXXXXX")"
    trap 'rm -rf "$STAGING"' EXIT
    for name in "$@"; do
      cp "$OUT_DIR/$name" "$STAGING/$name"
    done
    : > "$STAGING/.ok"
    if mv -T "$STAGING" "$ENTRY" 2>/dev/null; then
      trap - EXIT
    fi
    find "$CACHE_DIR" -mindepth 1 -maxdepth 1 -name '.*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true
    find "$CACHE_DIR" -mindepth 1 -maxdepth 1 ! -name '.*' -mtime +30 -exec rm -rf {} + 2>/dev/null || true
    ;;
  *)
    usage
    ;;
esac
