#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$ROOT"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}"
if [[ "$TARGET_DIR" != /* ]]; then
  TARGET_DIR="$ROOT/$TARGET_DIR"
fi
BUILT="$TARGET_DIR/wasm32-unknown-unknown/release/signature_kit_wasm.wasm"
ENGINE="$ROOT/packages/engine"
OUT_DIR="$ENGINE/dist/wasm"
OUT="$OUT_DIR/signature-kit.wasm"
FEATURES=()
OPT_LEVEL=2
WASM_OPT_LEVEL=-O3
PROFILE=()
if [[ "${1:-}" == "--signing" ]]; then
  OUT="$OUT_DIR/signature-kit-signing.wasm"
  FEATURES=(--no-default-features --features signing)
elif [[ "${1:-}" == "--compose" ]]; then
  OUT="$OUT_DIR/compose.wasm"
  FEATURES=(--no-default-features --features compose)
elif [[ "${1:-}" == "--compose-graphics" ]]; then
  OUT="$OUT_DIR/compose-graphics.wasm"
  FEATURES=(--no-default-features --features graphics)
elif [[ "${1:-}" == "--compose-photo" ]]; then
  OUT="$OUT_DIR/compose-photo.wasm"
  FEATURES=(--no-default-features --features photo)
elif [[ "${1:-}" == "--codecs" ]]; then
  OUT="$OUT_DIR/codecs.wasm"
  FEATURES=(--no-default-features --features codecs)
  OPT_LEVEL=z
  WASM_OPT_LEVEL=-Oz
  PROFILE=(--config profile.release.lto=false --config 'profile.release.package.signature-kit-crypto.opt-level=2')
fi

if [[ -x "$ENGINE/node_modules/binaryen/bin/wasm-opt" ]]; then
  WASM_OPT="$ENGINE/node_modules/binaryen/bin/wasm-opt"
elif command -v wasm-opt >/dev/null 2>&1; then
  WASM_OPT="$(command -v wasm-opt)"
else
  echo "wasm-opt not found; install the binaryen devDependency" >&2
  exit 1
fi

CARGO_TARGET_DIR="$TARGET_DIR" CARGO_PROFILE_RELEASE_OPT_LEVEL="$OPT_LEVEL" cargo build "${PROFILE[@]}" --locked --release --target wasm32-unknown-unknown --package signature-kit-wasm "${FEATURES[@]}"
mkdir -p "$OUT_DIR"
"$WASM_OPT" "$WASM_OPT_LEVEL" \
  --enable-bulk-memory \
  --enable-sign-ext \
  --enable-nontrapping-float-to-int \
  --enable-mutable-globals \
  --enable-multivalue \
  --enable-reference-types \
  --strip-debug \
  --strip-producers \
  --converge \
  "$BUILT" \
  -o "$OUT"
