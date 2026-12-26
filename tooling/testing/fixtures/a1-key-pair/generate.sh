#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

certificate() {
  openssl req -x509 -new -key "$work/$1.key" -subj "/CN=Fixture Signer" -set_serial 0x1001 \
    -not_before 20261120000000Z -not_after 20361120000000Z -out "$work/$1.pem"
  openssl x509 -in "$work/$1.pem" -outform DER -out "$work/$1.der"
}

for kind in rsa ec; do
  options=(-algorithm RSA -pkeyopt rsa_keygen_bits:2048)
  [ "$kind" = ec ] && options=(-algorithm EC -pkeyopt ec_paramgen_curve:P-256)
  openssl genpkey "${options[@]}" -out "$work/own.key" 2>/dev/null
  openssl genpkey "${options[@]}" -out "$work/other.key" 2>/dev/null
  certificate own
  certificate other
  until [ "$(stat -c %s "$work/own.der")" = "$(stat -c %s "$work/other.der")" ]; do
    certificate other
  done
  openssl pkcs12 -export -nomac -certpbe NONE -inkey "$work/own.key" \
    -in "$work/own.pem" -passout pass:changeit -out "$kind-matched.p12"
  python3 - "$kind" "$work" <<'PY'
import pathlib
import sys

kind, work = sys.argv[1], pathlib.Path(sys.argv[2])
own, other = (work / "own.der").read_bytes(), (work / "other.der").read_bytes()
pfx = pathlib.Path(f"{kind}-matched.p12").read_bytes()
assert pfx.count(own) == 1
pathlib.Path(f"{kind}-mismatched.p12").write_bytes(pfx.replace(own, other))
PY
done
