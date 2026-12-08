#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
OUT_DIR="$ROOT/packages/engine/dist/wasm"
OUT="$OUT_DIR/signature-kit.wasm"
SIGNING="$OUT_DIR/signature-kit-signing.wasm"
COMPOSE="$OUT_DIR/compose.wasm"
GRAPHICS="$OUT_DIR/compose-graphics.wasm"
PHOTO="$OUT_DIR/compose-photo.wasm"
CODECS="$OUT_DIR/codecs.wasm"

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

CACHE_DIR="${SIGNATURE_KIT_WASM_CACHE:-}"
if [[ -n "$CACHE_DIR" && -f "$CACHE_DIR/$KEY.wasm" && -f "$CACHE_DIR/$KEY-signing.wasm" && -f "$CACHE_DIR/$KEY-compose.wasm" && -f "$CACHE_DIR/$KEY-compose-graphics.wasm" && -f "$CACHE_DIR/$KEY-codecs.wasm" && -f "$CACHE_DIR/$KEY-compose-photo.wasm" ]]; then
  mkdir -p "$(dirname "$OUT")"
  cp "$CACHE_DIR/$KEY.wasm" "$OUT"
  cp "$CACHE_DIR/$KEY-signing.wasm" "$SIGNING"
  cp "$CACHE_DIR/$KEY-compose.wasm" "$COMPOSE"
  cp "$CACHE_DIR/$KEY-compose-graphics.wasm" "$GRAPHICS"
  cp "$CACHE_DIR/$KEY-compose-photo.wasm" "$PHOTO"
  cp "$CACHE_DIR/$KEY-codecs.wasm" "$CODECS"
  echo "WASM artifacts restored from cache $KEY"
else
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh" --signing
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh"
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh" --compose
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh" --compose-graphics
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh" --compose-photo
  bash "$ROOT/crates/wasm/scripts/build-wasm.sh" --codecs
fi

bun packages/engine/scripts/build-compose-fonts.ts

if [[ -n "$CACHE_DIR" ]]; then
  mkdir -p "$CACHE_DIR"
  cp "$OUT" "$CACHE_DIR/$KEY.wasm"
  cp "$SIGNING" "$CACHE_DIR/$KEY-signing.wasm"
  cp "$COMPOSE" "$CACHE_DIR/$KEY-compose.wasm"
  cp "$GRAPHICS" "$CACHE_DIR/$KEY-compose-graphics.wasm"
  cp "$PHOTO" "$CACHE_DIR/$KEY-compose-photo.wasm"
  cp "$CODECS" "$CACHE_DIR/$KEY-codecs.wasm"
fi
