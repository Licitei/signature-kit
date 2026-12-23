#!/usr/bin/env bash
set -euo pipefail

BLOOD_DIR="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$BLOOD_DIR/.." && pwd)"
LEVEL="${1:-speed}"
OUT="$BLOOD_DIR/.cache/$LEVEL"
WASM_OPT="$ROOT/packages/engine/node_modules/binaryen/bin/wasm-opt"

case "$LEVEL" in
  speed) BLOOD_OPT=3 RUST_OPT=3 WASM_LEVEL=-O3 ;;
  size) BLOOD_OPT=z RUST_OPT=z WASM_LEVEL=-Oz ;;
  *)
    echo "usage: build.sh [speed|size]" >&2
    exit 2
    ;;
esac

optimize() {
  "$WASM_OPT" "$WASM_LEVEL" \
    --enable-bulk-memory \
    --enable-sign-ext \
    --enable-nontrapping-float-to-int \
    --enable-mutable-globals \
    --enable-multivalue \
    --enable-reference-types \
    --enable-simd \
    --strip-debug \
    --strip-producers \
    --converge \
    "$1" -o "$2"
}

mkdir -p "$OUT"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$BLOOD_DIR/.cache/target}/$LEVEL"
cd "$BLOOD_DIR"
blood build probe_wasm --target wasm32-unknown-unknown --emit cdylib --opt "$BLOOD_OPT" -o "$OUT/probe.blood.raw.wasm"
optimize "$OUT/probe.blood.raw.wasm" "$OUT/probe.blood.wasm"
for module in flate der csv; do
  blood build "${module}_wasm" --target wasm32-unknown-unknown --emit cdylib --opt "$BLOOD_OPT" \
    -o "$OUT/$module.blood.raw.wasm"
  optimize "$OUT/$module.blood.raw.wasm" "$OUT/$module.blood.wasm"
  CARGO_PROFILE_RELEASE_OPT_LEVEL="$RUST_OPT" \
    cargo build --quiet --locked --release --target wasm32-unknown-unknown \
    --manifest-path oracle/Cargo.toml --no-default-features --features "parsers,$module"
  cp "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/signature_kit_blood_oracle.wasm" \
    "$OUT/$module.rust.raw.wasm"
  optimize "$OUT/$module.rust.raw.wasm" "$OUT/$module.rust.wasm"
done
