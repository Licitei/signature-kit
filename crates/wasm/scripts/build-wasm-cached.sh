#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="${SIGNATURE_KIT_WASM_ROOT:-$(cd "$SCRIPT_DIR/../../.." && pwd)}"
OUT_DIR="$ROOT/packages/engine/dist/wasm"
VARIANTS=(
  signature-kit-signing.wasm
  signature-kit.wasm
  compose.wasm
  compose-full.wasm
  compose-art.wasm
  codecs.wasm
  parsers.wasm
)

cd "$ROOT"
BINARYEN_MANIFEST="$(readlink -f packages/engine/node_modules/binaryen/package.json 2>/dev/null || true)"

variant_flag() {
  case "$1" in
    signature-kit-signing.wasm) echo "--signing" ;;
    signature-kit.wasm) echo "--tools" ;;
    compose.wasm) echo "--compose" ;;
    compose-full.wasm) echo "--compose-full" ;;
    compose-art.wasm) echo "--compose-art" ;;
    parsers.wasm) echo "--parsers" ;;
    codecs.wasm) echo "--codecs" ;;
    *)
      echo "unknown wasm variant: $1" >&2
      exit 2
      ;;
  esac
}

variant_inputs() {
  printf '%s\n' \
    Cargo.toml \
    Cargo.lock \
    rust-toolchain.toml \
    crates/wasm/Cargo.toml \
    crates/wasm/scripts/build-wasm.sh \
    crates/wasm/scripts/build-wasm-cached.sh \
    crates/wasm/scripts/wasm-cache.sh
  find crates/wasm/src -type f ! -name parsers.rs
  case "$1" in
    signature-kit.wasm)
      printf '%s\n' crates/flate/Cargo.toml crates/pdf/Cargo.toml crates/pdf/build.rs crates/font/Cargo.toml crates/crypto/Cargo.toml crates/zip/Cargo.toml
      find crates/flate/src crates/pdf/src crates/pdf/data crates/font/src crates/crypto/src crates/zip/src -type f
      ;;
    signature-kit-signing.wasm)
      printf '%s\n' crates/flate/Cargo.toml crates/pdf/Cargo.toml crates/pdf/build.rs crates/font/Cargo.toml crates/crypto/Cargo.toml crates/compose/Cargo.toml crates/zip/Cargo.toml
      find crates/flate/src crates/pdf/src crates/pdf/data crates/font/src crates/crypto/src crates/compose/src crates/compose/data crates/zip/src -type f
      ;;
    compose.wasm|compose-full.wasm|compose-art.wasm)
      printf '%s\n' crates/flate/Cargo.toml crates/pdf/Cargo.toml crates/pdf/build.rs crates/font/Cargo.toml crates/crypto/Cargo.toml crates/compose/Cargo.toml
      find crates/flate/src crates/pdf/src crates/pdf/data crates/font/src crates/crypto/src crates/compose/src crates/compose/data -type f
      ;;
    parsers.wasm)
      printf '%s\n' crates/wasm/src/parsers.rs crates/{csv,docx,flate,rtf,xlsx,xml,zip}/Cargo.toml
      find crates/{csv,docx,flate,rtf,xlsx,xml,zip}/src -type f
      ;;
    codecs.wasm)
      printf '%s\n' crates/cms/Cargo.toml crates/crypto/Cargo.toml crates/der/Cargo.toml crates/pkcs12/Cargo.toml crates/x509/Cargo.toml
      find crates/cms/src crates/crypto/src crates/der/src crates/pkcs12/src crates/x509/src -type f
      ;;
    *)
      echo "unknown wasm variant: $1" >&2
      exit 2
      ;;
  esac
}

variant_key() {
  local variant="$1"
  local digest
  digest="$(
    {
      printf 'variant:%s\n' "$variant"
      variant_inputs "$variant" | LC_ALL=C sort -u | xargs sha256sum
      if [[ -n "$BINARYEN_MANIFEST" ]]; then
        printf 'binaryen:%s\n' "$(sha256sum "$BINARYEN_MANIFEST" | cut -d' ' -f1)"
      fi
    } | sha256sum | cut -d' ' -f1
  )"
  printf '%s-%s\n' "${variant%.wasm}" "$digest"
}

if [[ "${1:-}" == "--key" ]]; then
  if [[ -n "${2:-}" ]]; then
    variant_key "$2"
    exit 0
  fi
  for variant in "${VARIANTS[@]}"; do
    variant_key "$variant"
  done | sha256sum | cut -d' ' -f1
  exit 0
fi

if [[ "${1:-}" == "--keys" ]]; then
  for variant in "${VARIANTS[@]}"; do
    printf '%s %s\n' "$variant" "$(variant_key "$variant")"
  done
  exit 0
fi

CACHE_DIR="${SIGNATURE_KIT_WASM_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/signature-kit-wasm}"
CACHE="$SCRIPT_DIR/wasm-cache.sh"

MISSING_VARIANTS=()
MISSING_KEYS=()
HIT_COUNT=0

for variant in "${VARIANTS[@]}"; do
  key="$(variant_key "$variant")"
  if bash "$CACHE" restore "$CACHE_DIR" "$key" "$OUT_DIR" "$variant"; then
    HIT_COUNT=$((HIT_COUNT + 1))
  else
    MISSING_VARIANTS+=("$variant")
    MISSING_KEYS+=("$key")
  fi
done

if [[ "${#MISSING_VARIANTS[@]}" -eq 0 ]]; then
  echo "WASM artifacts restored from cache (${HIT_COUNT}/${#VARIANTS[@]} hit)"
else
  echo "WASM cache: ${HIT_COUNT}/${#VARIANTS[@]} hit, building ${#MISSING_VARIANTS[@]} variant(s): ${MISSING_VARIANTS[*]}"
  TMP_BASE="${TMPDIR:-${XDG_CACHE_HOME:-$HOME/.cache}/signature-kit-wasm-tmp}"
  mkdir -p "$TMP_BASE"
  RAW_DIR="$(mktemp -d "$TMP_BASE/raw.XXXXXX")"
  PIDS=()
  cleanup() {
    local pid
    for pid in "${PIDS[@]:-}"; do
      if [[ -n "$pid" ]]; then
        kill "$pid" 2>/dev/null || true
      fi
    done
    rm -rf "$RAW_DIR"
  }
  trap cleanup EXIT

  OPT_CORES="${BINARYEN_CORES:-}"
  if [[ -z "$OPT_CORES" && "${#MISSING_VARIANTS[@]}" -gt 1 ]]; then
    OPT_CORES=4
  fi

  for idx in "${!MISSING_VARIANTS[@]}"; do
    variant="${MISSING_VARIANTS[$idx]}"
    key="${MISSING_KEYS[$idx]}"
    flag="$(variant_flag "$variant")"
    raw_file="$RAW_DIR/$variant"
    bash "$SCRIPT_DIR/build-wasm.sh" "$flag" --build-only "$raw_file"
    (
      if [[ -n "$OPT_CORES" ]]; then
        BINARYEN_CORES="$OPT_CORES" bash "$SCRIPT_DIR/build-wasm.sh" "$flag" --opt-only "$raw_file"
      else
        bash "$SCRIPT_DIR/build-wasm.sh" "$flag" --opt-only "$raw_file"
      fi
      bash "$CACHE" store "$CACHE_DIR" "$key" "$OUT_DIR" "$variant"
    ) &
    PIDS+=("$!")
  done

  STATUS=0
  for pid in "${PIDS[@]}"; do
    if ! wait "$pid"; then
      STATUS=1
    fi
  done
  PIDS=()
  if [[ "$STATUS" -ne 0 ]]; then
    exit "$STATUS"
  fi
fi

bun packages/engine/scripts/build-compose-fonts.ts
