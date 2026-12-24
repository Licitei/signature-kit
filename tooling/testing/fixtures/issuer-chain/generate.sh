#!/usr/bin/env bash
set -euo pipefail

fixtures=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cd "$work"

not_before=20261120000000Z
not_after=20361120000000Z
issued=20261210000000Z

authority() {
  local name=$1 issuer=${2:-$1}
  mkdir "$name"
  touch "$name/index.txt"
  printf '%s000\n' "$3" > "$name/serial"
  printf '01\n' > "$name/crlnumber"
  cat > "$name/ca.cnf" <<CONF
[ca]
default_ca=local
[local]
database=$name/index.txt
new_certs_dir=$name
certificate=$name.pem
private_key=$name.key
serial=$name/serial
crlnumber=$name/crlnumber
default_md=sha256
policy=policy
[policy]
commonName=supplied
[root]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
[authority]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
authorityInfoAccess=caIssuers;URI:http://$name.pki.example/$name.p7c
crlDistributionPoints=URI:http://$name.pki.example/$name.crl
[signer]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
authorityInfoAccess=caIssuers;URI:http://$name.pki.example/$name.p7c
crlDistributionPoints=URI:http://$name.pki.example/$name.crl
[tsa]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=critical,timeStamping
authorityInfoAccess=caIssuers;URI:http://$name.pki.example/$name.p7c
crlDistributionPoints=URI:http://$name.pki.example/$name.crl
CONF
  if [ "$issuer" = "$name" ]; then issue "$name" "$name" root -selfsign; else issue "$issuer" "$name" authority; fi
}

issue() {
  openssl req -new -newkey rsa:2048 -nodes -subj "/CN=Issuer Chain $2" -keyout "$2.key" -out "$2.csr" 2>/dev/null
  openssl ca -config "$1/ca.cnf" -batch -notext "${@:4}" -extensions "$3" -in "$2.csr" -out "$2.pem" \
    -startdate "$not_before" -enddate "$not_after"
  openssl x509 -in "$2.pem" -outform DER -out "$fixtures/$2.der"
}

bundle() {
  openssl crl2pkcs7 -nocrl -certfile "$2.pem" -certfile "$1.pem" -outform DER -out "$fixtures/$1.p7c"
}

authority root root 1
authority outer root 2
authority inner outer 3
issue inner signer signer
issue inner tsa tsa
bundle inner signer
bundle outer inner
bundle root outer
cp inner/index.txt inner/valid.txt
openssl ca -config inner/ca.cnf -revoke signer.pem -crl_reason certificateHold
sed -i -E "s/[0-9]{12}Z,certificateHold/261205000000Z,certificateHold/" inner/index.txt
openssl ca -config inner/ca.cnf -gencrl -crl_lastupdate 20261208000000Z -crl_nextupdate "$not_after" -out crl.pem
openssl crl -in crl.pem -outform DER -out "$fixtures/inner-holds-signer.crl"
cp inner/valid.txt inner/index.txt
for name in root outer inner; do
  openssl ca -config "$name/ca.cnf" -gencrl -crl_lastupdate "$issued" -crl_nextupdate "$not_after" -out crl.pem
  openssl crl -in crl.pem -outform DER -out "$fixtures/$name.crl"
done
openssl ca -config inner/ca.cnf -revoke tsa.pem -crl_reason keyCompromise
sed -i -E "s/[0-9]{12}Z,keyCompromise/261205000000Z,keyCompromise/" inner/index.txt
openssl ca -config inner/ca.cnf -gencrl -crl_lastupdate "$issued" -crl_nextupdate "$not_after" -out crl.pem
openssl crl -in crl.pem -outform DER -out "$fixtures/inner-revokes-tsa.crl"
cat inner.pem outer.pem > chain.pem
openssl pkcs12 -export -inkey signer.key -in signer.pem -passout pass:changeit -out "$fixtures/signer.p12"
openssl pkcs12 -export -inkey signer.key -in signer.pem -certfile chain.pem -passout pass:changeit \
  -out "$fixtures/signer-with-chain.p12"
openssl pkcs12 -export -inkey tsa.key -in tsa.pem -passout pass:changeit -out "$fixtures/tsa.p12"
chmod 644 "$fixtures"/*.p12
