#!/usr/bin/env bash
set -euo pipefail

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
mkdir -p -- "${1:-$source_dir}"
fixtures=$(cd -- "${1:-$source_dir}" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"

not_before=20261120000000Z
not_after=20361120000000Z
issued=20261210000000Z

cat > ca.cnf <<'CONF'
[ca]
default_ca=local
[local]
database=index.txt
new_certs_dir=.
certificate=ca.pem
private_key=ca.key
serial=serial
crlnumber=crlnumber
default_md=sha256
policy=policy
[policy]
commonName=supplied
[root]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign,digitalSignature
[signer]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
[tsa]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,timeStamping
CONF
touch index.txt
printf '1000\n' > serial
printf '01\n' > crlnumber

request() {
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=TSA Revocation Test $1" -keyout "$1.key" -out "$1.csr"
}

request ca
openssl ca -config ca.cnf -batch -notext -selfsign -extensions root -in ca.csr -out ca.pem \
  -startdate "$not_before" -enddate "$not_after"
for entry in signer:signer tsa:tsa other-tsa:tsa; do
  name=${entry%%:*}
  request "$name"
  openssl ca -config ca.cnf -batch -notext -extensions "${entry##*:}" -in "$name.csr" -out "$name.pem" \
    -startdate "$not_before" -enddate "$not_after"
done
for name in ca signer tsa other-tsa; do
  openssl x509 -in "$name.pem" -outform DER -out "$fixtures/$name.der"
done
for name in signer tsa other-tsa; do
  openssl pkcs12 -export -inkey "$name.key" -in "$name.pem" -certfile ca.pem \
    -passout pass:changeit -out "$fixtures/$name.p12"
done
cp index.txt valid.txt

crl() {
  local name=$1 revocation=$2 next=${3:-$not_after} subject=${4:-tsa}
  local serial
  serial=$(openssl x509 -in "$subject.pem" -noout -serial | cut -d= -f2)
  awk -F '\t' -v OFS='\t' -v serial="$serial" -v revocation="$revocation" \
    '$4 == serial && revocation != "" { $1 = "R"; $3 = revocation } { print }' valid.txt > index.txt
  openssl ca -config ca.cnf -gencrl -crl_lastupdate "$issued" -crl_nextupdate "$next" -out crl.pem
  openssl crl -in crl.pem -outform DER -out "$fixtures/$name.crl"
}
issued=20261201000000Z crl clear ''
crl good ''
crl before-superseded 261128000000Z,superseded
crl after-unspecified 261205000000Z,unspecified
crl after-affiliation-changed 261205000000Z,affiliationChanged
crl after-superseded 261205000000Z,superseded
crl after-cessation 261205000000Z,cessationOfOperation
crl after-key-compromise 261205000000Z,keyCompromise
crl after-no-reason 261205000000Z
crl after-key-compromise-expired 261205000000Z,keyCompromise 20261217000000Z
crl later-superseded 261209000000Z,superseded
crl hold 261205000000Z,certificateHold
crl signer-key-compromise 261205000000Z,keyCompromise "$not_after" signer
crl signer-key-compromise-expired 261205000000Z,keyCompromise 20261217000000Z signer
crl signer-later-key-compromise 261209000000Z,keyCompromise "$not_after" signer
crl signer-hold 261205000000Z,certificateHold "$not_after" signer
issued=20261211000000Z crl release ''
