#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
OUT_DIR="$ROOT/packages/engine/dist/wasm"
WASM=(signature-kit.wasm signature-kit-signing.wasm compose.wasm compose-full.wasm compose-art.wasm codecs.wasm)

cd "$ROOT"
BINARYEN_MANIFEST="$(readlink -f packages/engine/node_modules/binaryen/package.json 2>/dev/null || true)"
KEY="$(
  {
    find crates/wasm/src crates/pdf/src crates/pdf/data crates/font crates/compose crates/crypto/src crates/der/src crates/x509/src crates/cms/src crates/pkcs12/src -type f
    printf '%s\n' Cargo.toml Cargo.lock rust-toolchain.toml crates/pdf/Cargo.toml crates/pdf/build.rs crates/crypto/Cargo.toml crates/der/Cargo.toml crates/x509/Cargo.toml crates/cms/Cargo.toml crates/pkcs12/Cargo.toml crates/wasm/Cargo.toml crates/wasm/scripts/build-wasm.sh crates/wasm/scripts/build-wasm-cached.sh
  } | LC_ALL=C sort | xargs sha256sum | {
    cat
    if [[ -n "$BINARYEN_MANIFEST" ]]; then sha256sum "$BINARYEN_MANIFEST" | cut -d' ' -f1; fi
  } | sha256sum | cut -d' ' -f1
)"

if [[ "${1:-}" == "--key" ]]; then
  echo "$KEY"
  exit 0
fi

CACHE_DIR="${SIGNATURE_KIT_WASM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/signature-kit-wasm}"
CACHE="$ROOT/crates/wasm/scripts/wasm-cache.sh"
if bash "$CACHE" restore "$CACHE_DIR" "$KEY" "$OUT_DIR" "${WASM[@]}"; then
  echo "WASM artifacts restored from cache $KEY"
else
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh" --signing
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh"
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh" --compose
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh" --compose-full
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh" --compose-art
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh" --codecs
  bash "$CACHE" store "$CACHE_DIR" "$KEY" "$OUT_DIR" "${WASM[@]}"
fi

bun packages/engine/scripts/build-compose-fonts.ts
