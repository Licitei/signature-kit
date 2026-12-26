#!/usr/bin/env bash
set -euo pipefail

fixtures=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"

cat > ca.cnf <<'CONF'
[ca]
default_ca=local
[local]
database=index.txt
new_certs_dir=.
certificate=ca.pem
private_key=ca.key
serial=serial
default_md=sha256
policy=policy
[policy]
commonName=supplied
[root]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
[signer]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
CONF
touch index.txt
printf '1000\n' > serial

request() {
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=Expired Signer Test $1" -keyout "$1.key" -out "$1.csr"
}

request ca
openssl ca -config ca.cnf -batch -notext -selfsign -extensions root -in ca.csr -out ca.pem \
  -startdate 20261120000000Z -enddate 20361120000000Z
request signer
openssl ca -config ca.cnf -batch -notext -extensions signer -in signer.csr -out signer.pem \
  -startdate 20261120000000Z -enddate 20261205000000Z
openssl x509 -in ca.pem -outform DER -out "$fixtures/ca.der"
openssl pkcs12 -export -inkey signer.key -in signer.pem -certfile ca.pem -passout pass:changeit \
  -out "$fixtures/signer.p12"
chmod 644 "$fixtures/signer.p12"
