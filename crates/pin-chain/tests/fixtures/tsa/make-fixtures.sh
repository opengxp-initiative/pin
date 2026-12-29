#!/bin/sh
# Regenerates the RFC 3161 test fixtures with OpenSSL 3 (`openssl ts`). Synthetic test PKI only: the private keys
# are created in a temporary directory and deleted; only certificates, requests and tokens are kept.
#   sh crates/pin-chain/tests/fixtures/tsa/make-fixtures.sh
set -eu
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
printf '%s' '{"v":1,"type":"pin.trail-anchor","workspace":"demo","tenant":"demo-org","seq":7,"hash":"aa","anchoredAt":"2026-11-09T12:00:00.000Z","trigger":"scheduled","keyId":"0123456789abcdef"}' > statement.txt

cat > openssl.cnf <<'CNF'
[ req ]
distinguished_name = dn
prompt = no
[ dn ]
CN = placeholder
[ ca_ext ]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
[ tsa_ext ]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,timeStamping
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid
[ plain_ext ]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature
subjectKeyIdentifier = hash
[ tsa ]
default_tsa = tsa_config
[ tsa_config ]
serial = ./serial
crypto_device = builtin
signer_digest = sha256
default_policy = 1.3.6.1.4.1.99999.1
other_policies = 1.3.6.1.4.1.99999.2
digests = sha256, sha384, sha512
accuracy = secs:1
ordering = no
tsa_name = no
ess_cert_id_chain = no
ess_cert_id_alg = sha256
CNF
echo 01 > serial

ca() { # name keyalg
  openssl genpkey $2 -out "$1.key" 2>/dev/null
  openssl req -new -x509 -config openssl.cnf -key "$1.key" -subj "/CN=Pin Test $1" -days 3650 \
    -set_serial 1 -extensions ca_ext -out "$1.pem"
}
leaf() { # name keyalg issuer ext [extra x509 options]
  openssl genpkey $2 -out "$1.key" 2>/dev/null
  openssl req -new -config openssl.cnf -key "$1.key" -subj "/CN=Pin Test $1" -out "$1.csr"
  openssl x509 -req -in "$1.csr" -CA "$3.pem" -CAkey "$3.key" -set_serial 2 -days 3000 \
    -extfile openssl.cnf -extensions "$4" ${5:-} -out "$1.pem" 2>/dev/null
}
# Signs the TSTInfo of token-ec.tst again with any certificate (openssl ts -reply would refuse a non-TSA one).
cms_token() { # signer out [chain]
  openssl cms -sign -in tstinfo.der -binary -nodetach -outform DER -econtent_type id-smime-ct-TSTInfo -md sha256 \
    -nosmimecap -keyid -signer "$1.pem" -inkey "$1.key" -certfile "${3:-root.pem}" -out "$here/$2.tst"
}
stamp() { # signer out
  openssl ts -reply -config openssl.cnf -queryfile request.tsq -signer "$1.pem" -inkey "$1.key" \
    -chain root.pem -out "$2.tsr" 2>/dev/null
  openssl ts -reply -in "$2.tsr" -token_out -out "$here/$2.tst" 2>/dev/null
}

ca root '-algorithm EC -pkeyopt ec_paramgen_curve:P-256'
ca other-root '-algorithm EC -pkeyopt ec_paramgen_curve:P-384'
leaf tsa-rsa '-algorithm RSA -pkeyopt rsa_keygen_bits:2048' root tsa_ext
leaf tsa-ec '-algorithm EC -pkeyopt ec_paramgen_curve:P-384' root tsa_ext

# A chain through an intermediate, and through a "CA" that is not one.
leaf inter '-algorithm EC -pkeyopt ec_paramgen_curve:P-256' root ca_ext
leaf tsa-inter '-algorithm EC -pkeyopt ec_paramgen_curve:P-256' inter tsa_ext
leaf not-ca '-algorithm EC -pkeyopt ec_paramgen_curve:P-256' root plain_ext
leaf tsa-under-not-ca '-algorithm EC -pkeyopt ec_paramgen_curve:P-256' not-ca tsa_ext
# A TSA certificate that had expired long before the token, and one without the timestamping EKU.
leaf tsa-expired '-algorithm EC -pkeyopt ec_paramgen_curve:P-256' root tsa_ext '-not_before 20200101000000Z -not_after 20200201000000Z'
leaf not-tsa '-algorithm EC -pkeyopt ec_paramgen_curve:P-256' root plain_ext
# An impostor CA with the root's name but another key.
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out impostor.key 2>/dev/null
openssl req -new -x509 -config openssl.cnf -key impostor.key -subj "/CN=Pin Test root" -days 3650 -set_serial 9 \
  -extensions ca_ext -out impostor.pem
leaf tsa-impostor '-algorithm EC -pkeyopt ec_paramgen_curve:P-256' impostor tsa_ext

openssl ts -query -data statement.txt -sha256 -cert -out request.tsq
cp request.tsq "$here/request.tsq"
stamp tsa-rsa token-rsa
stamp tsa-ec token-ec
openssl ts -reply -config openssl.cnf -queryfile request.tsq -signer tsa-rsa.pem -inkey tsa-rsa.key \
  -chain root.pem -out "$here/response-rsa.tsr" 2>/dev/null
# The TSTInfo of token-ec.tst, re-signed by the certificates above (CMS with a subject key identifier).
openssl asn1parse -inform DER -in "$here/token-ec.tst" -strparse "$(openssl asn1parse -inform DER -in "$here/token-ec.tst" | awk '/OCTET STRING/ && /HEX DUMP/ {split($1,a,":"); print a[1]; exit}')" -noout -out tstinfo.der
cms_token tsa-ec token-ec-keyid
cat inter.pem root.pem > inter-chain.pem
cms_token tsa-inter token-intermediate inter-chain.pem
cat not-ca.pem root.pem > not-ca-chain.pem
cms_token tsa-under-not-ca token-not-ca not-ca-chain.pem
cms_token tsa-expired token-expired
cms_token not-tsa token-not-tsa
cms_token tsa-impostor token-impostor impostor.pem
cp statement.txt root.pem other-root.pem "$here/"
openssl ts -verify -in "$here/response-rsa.tsr" -data statement.txt -CAfile root.pem -untrusted tsa-rsa.pem >/dev/null
echo "fixtures written to $here"
