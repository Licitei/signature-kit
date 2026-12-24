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
OPT_LEVEL=3
WASM_OPT_LEVEL=-O3
RUST_FLAGS="-Cllvm-args=-inline-threshold=100"
PROFILE=()
MODE="all"
RAW_PATH=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tools)
      OUT="$OUT_DIR/signature-kit.wasm"
      FEATURES=()
      OPT_LEVEL=3
      PROFILE=(
        --config 'profile.release.package.signature-kit-redact.opt-level="z"'
        --config 'profile.release.package.signature-kit-font.opt-level="z"'
        --config 'profile.release.package.signature-kit-wasm.opt-level="s"'
      )
      ;;
    --signing)
      OUT="$OUT_DIR/signature-kit-signing.wasm"
      FEATURES=(--no-default-features --features signing)
      OPT_LEVEL=2
      ;;
    --compose)
      OUT="$OUT_DIR/compose.wasm"
      FEATURES=(--no-default-features --features compose)
      OPT_LEVEL=3
      ;;
    --compose-art)
      OUT="$OUT_DIR/compose-art.wasm"
      FEATURES=(--no-default-features --features art)
      OPT_LEVEL=s
      WASM_OPT_LEVEL=-Oz
      RUST_FLAGS=""
      PROFILE=(
        --config 'profile.release.package.signature-kit-flate.opt-level=2'
        --config 'profile.release.package.signature-kit-pdf-core.opt-level=2'
      )
      ;;
    --parsers)
      OUT="$OUT_DIR/parsers.wasm"
      FEATURES=(--no-default-features --features parsers)
      OPT_LEVEL=z
      WASM_OPT_LEVEL=-Oz
      RUST_FLAGS=""
      PROFILE=(
        --config 'profile.release.package.signature-kit-docx.opt-level="s"'
        --config 'profile.release.package.signature-kit-rtf.opt-level=2'
        --config 'profile.release.package.signature-kit-xlsx.opt-level="s"'
        --config 'profile.release.package.signature-kit-xml.opt-level="s"'
      )
      ;;
    --codecs)
      OUT="$OUT_DIR/codecs.wasm"
      FEATURES=(--no-default-features --features codecs)
      OPT_LEVEL=z
      WASM_OPT_LEVEL=-Oz
      RUST_FLAGS=""
      PROFILE=(
        --config 'profile.release.package.signature-kit-crypto.opt-level=2'
        --config 'profile.release.package.signature-kit-x509.opt-level="s"'
      )
      ;;
    --build-only)
      [[ $# -ge 2 ]] || { echo "missing path for --build-only" >&2; exit 2; }
      MODE="build-only"
      RAW_PATH="$2"
      shift
      ;;
    --opt-only)
      [[ $# -ge 2 ]] || { echo "missing path for --opt-only" >&2; exit 2; }
      MODE="opt-only"
      RAW_PATH="$2"
      shift
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

run_cargo() {
  local name
  for name in "${!CARGO_PROFILE_@}"; do
    unset "$name"
  done
  unset RUSTUP_TOOLCHAIN
  CARGO_TARGET_DIR="$TARGET_DIR" CARGO_ENCODED_RUSTFLAGS="$RUST_FLAGS" CARGO_INCREMENTAL=0 CARGO_PROFILE_RELEASE_OPT_LEVEL="$OPT_LEVEL" cargo build "${PROFILE[@]}" --locked --release --target wasm32-unknown-unknown --package signature-kit-wasm "${FEATURES[@]}"
}

resolve_wasm_opt() {
  if [[ -x "$ENGINE/node_modules/binaryen/bin/wasm-opt" ]]; then
    WASM_OPT="$ENGINE/node_modules/binaryen/bin/wasm-opt"
  elif command -v wasm-opt >/dev/null 2>&1; then
    WASM_OPT="$(command -v wasm-opt)"
  else
    echo "wasm-opt not found; install the binaryen devDependency" >&2
    exit 1
  fi
}

run_wasm_opt() {
  local input="$1"
  local staging="$OUT.$$"
  resolve_wasm_opt
  mkdir -p "$OUT_DIR"
  trap 'rm -f "$staging"' EXIT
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
    "$input" \
    -o "$staging"
  mv -f "$staging" "$OUT"
  trap - EXIT
}

case "$MODE" in
  build-only)
    run_cargo
    mkdir -p "$(dirname "$RAW_PATH")"
    cp "$BUILT" "$RAW_PATH"
    ;;
  opt-only)
    run_wasm_opt "$RAW_PATH"
    ;;
  all)
    run_cargo
    run_wasm_opt "$BUILT"
    ;;
esac
