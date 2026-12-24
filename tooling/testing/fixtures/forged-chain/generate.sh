#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
mkdir -p -- "${1:-$source_dir}"
fixtures=$(cd -- "${1:-$source_dir}" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"

validity=(-not_before 20261120000000Z -not_after 20361120000000Z)
authority=(
  -addext 'basicConstraints=critical,CA:TRUE'
  -addext 'keyUsage=critical,keyCertSign,cRLSign'
)
certificate() {
  local file=$1 name=$2
  shift 2
  openssl req -x509 -newkey rsa:2048 -nodes -sha256 "${validity[@]}" \
    -subj "/CN=Forged Chain Test $name" "$@" \
    -addext 'subjectKeyIdentifier=none' -addext 'authorityKeyIdentifier=none' \
    -keyout "$file.key" -out "$file.pem"
}
issued_by() {
  issuer=(-CA "$1.pem" -CAkey "$1.key")
}
bundle() {
  local name=$1 leaf=$2
  shift 2
  cat "$leaf.pem" "$@" > chain.pem
  openssl pkcs12 -export -inkey "$leaf.key" -in chain.pem \
    -passout pass:changeit -out "$fixtures/$name.p12"
}
certificate root Root "${authority[@]}"
certificate impostor-root Root "${authority[@]}"
issued_by root
certificate intermediate Intermediate "${authority[@]}" "${issuer[@]}"
certificate rekeyed-intermediate Intermediate "${authority[@]}" "${issuer[@]}"
issued_by impostor-root
certificate forged-by-root Signer "${issuer[@]}"
certificate impostor-intermediate Intermediate "${authority[@]}" "${issuer[@]}"
issued_by impostor-intermediate
certificate forged-by-intermediate Signer "${issuer[@]}"
issued_by rekeyed-intermediate
certificate rekeyed Signer "${issuer[@]}"

bundle forged forged-by-root
bundle forged-with-root forged-by-root root.pem
bundle forged-with-chain forged-by-intermediate intermediate.pem root.pem
bundle rekeyed rekeyed intermediate.pem rekeyed-intermediate.pem root.pem
openssl x509 -in root.pem -outform DER -out "$fixtures/root.der"
