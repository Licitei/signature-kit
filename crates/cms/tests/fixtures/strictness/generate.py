"""Regenerates cases.manifest: python3 generate.py > cases.manifest

Rows: `content <hex>`, `at <seconds>`, `root <hex>` and
`case <name> <cms hex> <verdict> <openssl>`. The verdict is `trusted` (signature and
chain hold), `valid` (signature only), `invalid`, or the error code. The last column is
`openssl cms -verify -cades` on the same bytes."""

import datetime
import hashlib
import subprocess
import tempfile
from pathlib import Path

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

AT = 1_770_000_000
DAY = 86_400
CONTENT = b"SignatureKit CMS strictness\n"
ECDSA = "1.2.840.10045.4.3."
SHA = "2.16.840.1.101.3.4.2."
CMS = "1.2.840.113549.1."
DECODE = "cms.DECODE_ERROR"


def tlv(tag, *parts):
    body = b"".join(parts)
    size = len(body)
    if size < 128:
        return bytes([tag, size]) + body
    octets = size.to_bytes((size.bit_length() + 7) // 8, "big")
    return bytes([tag, 0x80 | len(octets)]) + octets + body


def seq(*parts):
    return tlv(0x30, *parts)


def integer(value):
    return tlv(2, value.to_bytes(value.bit_length() // 8 + 1, "big"))


def base128(value):
    out = [value & 0x7F]
    while value := value >> 7:
        out.insert(0, value & 0x7F | 0x80)
    return bytes(out)


def oid(text):
    first, second, *rest = map(int, text.split("."))
    return tlv(6, base128(first * 40 + second), *map(base128, rest))


def utc(seconds):
    stamp = datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc)
    return tlv(23, stamp.strftime("%y%m%d%H%M%SZ").encode())


def name(value, tag=12):
    return seq(tlv(0x31, seq(oid("2.5.4.3"), tlv(tag, value.encode()))))


def octets(value):
    return tlv(4, value)


def indefinite(encoded):
    header = 2 if encoded[1] < 128 else 2 + (encoded[1] & 0x7F)
    return encoded[:1] + b"\x80" + encoded[header:] + b"\0\0"


def long_length(encoded):
    assert encoded[1] < 128
    return encoded[:1] + b"\x81" + encoded[1:]


def sign(private, data, digest=hashes.SHA256()):
    return private.sign(data, ec.ECDSA(digest, deterministic_signing=True))


def extension(kind, value):
    return seq(oid(kind), tlv(1, b"\xff"), octets(value))


def certificate(subject, holder, issuer, signer, serial, *extensions, spki=None):
    spki = spki or holder.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    tbs = seq(
        tlv(0xA0, integer(2)),
        integer(serial),
        seq(oid(ECDSA + "2")),
        issuer,
        seq(utc(AT - 100 * DAY), utc(AT + 900 * DAY)),
        subject,
        spki,
        tlv(0xA3, seq(*extensions)),
    )
    return seq(tbs, seq(oid(ECDSA + "2")), tlv(3, b"\0", sign(signer, tbs)))


ROOT_KEY, LEAF_KEY = (ec.derive_private_key(secret, ec.SECP256R1()) for secret in (21, 22))
ROOT_NAME, SERIAL, NULL = name("F05 CMS Root"), 0x80F5, tlv(5)
ROOT = certificate(
    ROOT_NAME, ROOT_KEY, ROOT_NAME, ROOT_KEY, 1,
    extension("2.5.29.19", seq(tlv(1, b"\xff"))), extension("2.5.29.15", tlv(3, b"\x01\x06")),
)
LEAF = certificate(
    name("F05 CMS Holder"), LEAF_KEY, ROOT_NAME, ROOT_KEY, SERIAL,
    extension("2.5.29.15", tlv(3, b"\x06\xc0")),
)
MIDDLE_KEY, DECOY_KEY = (ec.derive_private_key(secret, ec.SECP256R1()) for secret in (23, 24))
MIDDLE_NAME = name("F05 CMS Issuing")
AUTHORITY = (
    extension("2.5.29.19", seq(tlv(1, b"\xff"))), extension("2.5.29.15", tlv(3, b"\x01\x06")),
)
MIDDLE = certificate(MIDDLE_NAME, MIDDLE_KEY, ROOT_NAME, ROOT_KEY, 0x40, *AUTHORITY)
DECOYS = [
    certificate(MIDDLE_NAME, DECOY_KEY, ROOT_NAME, DECOY_KEY, serial, *AUTHORITY)
    for serial in (0x20, 0x60)
]
REKEYED = certificate(MIDDLE_NAME, DECOY_KEY, ROOT_NAME, ROOT_KEY, 0x30, *AUTHORITY)
CROWD = [
    certificate(MIDDLE_NAME, DECOY_KEY, ROOT_NAME, ROOT_KEY, serial, *AUTHORITY)
    for serial in range(0x100, 0x120)
]
ISSUED = certificate(
    name("F05 CMS Holder"), LEAF_KEY, MIDDLE_NAME, MIDDLE_KEY, SERIAL,
    extension("2.5.29.15", tlv(3, b"\x06\xc0")),
)
OTHER_IDENTIFIER = certificate(
    MIDDLE_NAME, MIDDLE_KEY, ROOT_NAME, ROOT_KEY, 0x41, *AUTHORITY,
    seq(oid("2.5.29.14"), octets(octets(b"replacement"))),
)
IDENTIFYING = certificate(
    name("F05 CMS Holder"), LEAF_KEY, MIDDLE_NAME, MIDDLE_KEY, SERIAL,
    extension("2.5.29.15", tlv(3, b"\x06\xc0")),
    seq(oid("2.5.29.35"), octets(seq(tlv(0x80, b"original")))),
)
SERVER = certificate(
    name("F05 CMS Holder"), LEAF_KEY, ROOT_NAME, ROOT_KEY, SERIAL,
    extension("2.5.29.15", tlv(3, b"\x06\xc0")),
    seq(oid("2.5.29.37"), octets(seq(oid("1.3.6.1.5.5.7.3.1")))),
)
SIGNS = extension("2.5.29.15", tlv(3, b"\x06\xc0"))
RECASED_NAME, SHOUTED_NAME = name("F05 cms root"), name("F05 CMS ROOT")
RECASED = certificate(name("F05 CMS Other"), DECOY_KEY, RECASED_NAME, DECOY_KEY, SERIAL, SIGNS)
REISSUED = [
    certificate(name(f"F05 CMS Other {number}"), DECOY_KEY, ROOT_NAME, DECOY_KEY, SERIAL, SIGNS)
    for number in range(32)
]
POINTS = serialization.PublicFormat
CURVES = [
    ("p256", ec.SECP256R1(), "1.2.840.10045.3.1.7", "2", hashes.SHA256()),
    ("p384", ec.SECP384R1(), "1.3.132.0.34", "3", hashes.SHA384()),
    ("p521", ec.SECP521R1(), "1.3.132.0.35", "4", hashes.SHA512()),
]


def ec_spki(private, curve, form):
    point = private.public_key().public_bytes(serialization.Encoding.X962, form)
    return seq(seq(oid("1.2.840.10045.2.1"), oid(curve)), tlv(3, b"\0", point))


def point_cases(label, curve, curve_oid, algorithm, function):
    private = ec.derive_private_key(25, curve)
    digest = seq(oid(SHA + str(int(algorithm) - 1)))
    for kind, form in [("uncompressed", POINTS.UncompressedPoint), ("compressed", POINTS.CompressedPoint)]:
        holder = certificate(
            name("F05 CMS Holder"), private, ROOT_NAME, ROOT_KEY, SERIAL, SIGNS,
            spki=ec_spki(private, curve_oid, form),
        )
        yield (
            f"key-{label}-{kind}",
            cms(None, digest, digest, ECDSA + algorithm, function=function, certificates=holder, key=private),
            "trusted",
        )


UNSUPPORTED_KEY = certificate(
    name("F05 CMS Holder"), LEAF_KEY, ROOT_NAME, ROOT_KEY, SERIAL, SIGNS,
    spki=seq(seq(oid("1.2.840.10045.2.1"), oid("1.3.132.0.10")), tlv(3, b"\0\4", bytes(64))),
)
OFF_CURVE_KEY = certificate(
    name("F05 CMS Holder"), LEAF_KEY, ROOT_NAME, ROOT_KEY, SERIAL, SIGNS,
    spki=seq(seq(oid("1.2.840.10045.2.1"), oid("1.2.840.10045.3.1.7")), tlv(3, b"\0\2", integer(1)[2:].rjust(32, b"\0"))),
)
SHA256 = seq(oid(SHA + "1"))


def attribute(kind, *values):
    return seq(oid(CMS + "9." + kind), tlv(0x31, *values))


def identity(issuer=ROOT_NAME, serial=SERIAL, extra=b""):
    return seq(seq(tlv(0xA4, issuer), extra), integer(serial))


def ess(*fields, after=b"", outer=b"", digest=hashlib.sha256(LEAF).digest()):
    return attribute("16.2.47", seq(seq(seq(octets(digest), *fields), after), outer))


def policy(*fields):
    return attribute("16.2.15", seq(oid("2.16.76.1.7.1.11.1.1"), *fields))


CONTENT_TYPE = attribute("3", oid(CMS + "7.1"))
DIGEST = attribute("4", octets(hashlib.sha256(CONTENT).digest()))
TIME = attribute("5", utc(AT))
ESS = ess(identity())
POLICY_HASH = seq(SHA256, octets(b"\x11" * 32))
QUALIFIER = seq(seq(oid(CMS + "9.16.5.1"), tlv(22, b"http://example.test/policy.der")))
POLICY = policy(POLICY_HASH, QUALIFIER)


def ordered(*attributes):
    return b"".join(sorted(attributes))


def cms(
    signed=ordered(CONTENT_TYPE, DIGEST, TIME, ESS),
    digests=SHA256,
    digest=SHA256,
    algorithm=ECDSA + "2",
    parameters=b"",
    function=hashes.SHA256(),
    sid=seq(ROOT_NAME, integer(SERIAL)),
    version=1,
    unsigned=b"",
    wrap=lambda encoded: encoded,
    covered=None,
    certificates=LEAF,
    key=LEAF_KEY,
):
    field = tlv(0xA0, signed) if signed is not None else b""
    data = covered or (CONTENT if signed is None else b"\x31" + field[1:])
    signer = seq(
        integer(version), sid, digest, wrap(field) if field else b"",
        seq(oid(algorithm), parameters), octets(sign(key, data, function)), unsigned,
    )
    return seq(
        oid(CMS + "7.2"),
        tlv(0xA0, seq(
            integer(1), tlv(0x31, digests), seq(oid(CMS + "7.1")), tlv(0xA0, certificates), tlv(0x31, signer),
        )),
    )


def issued(*others):
    return cms(None, sid=seq(MIDDLE_NAME, integer(SERIAL)), certificates=ISSUED + b"".join(others))


def signed(*attributes, **options):
    return cms(ordered(CONTENT_TYPE, DIGEST, *attributes), **options)


SORTED = [CONTENT_TYPE, DIGEST, TIME, ESS]
OTHER_NAME = name("F05 Another Root")
EXTRA = attribute("16.2.99", integer(2), integer(1))
SPLIT = attribute("4", tlv(0x24, octets(hashlib.sha256(CONTENT).digest()[:16]), octets(hashlib.sha256(CONTENT).digest()[16:])))
CASES = [
    ("baseline", cms(), "trusted"),
    ("no-signed-attributes", cms(None), "trusted"),
    ("no-ess", signed(), "trusted"),
    ("unsigned-attributes-in-ber", cms(unsigned=indefinite(tlv(0xA1, attribute("16.2.99", integer(2), integer(1)), attribute("16.2.98", NULL)))), "trusted"),
    ("envelope-in-ber", indefinite(cms()), "trusted"),
    ("attributes-unsorted", cms(b"".join(sorted(SORTED, reverse=True))), DECODE),
    ("attributes-unsorted-signed-sorted", cms(b"".join(sorted(SORTED, reverse=True)), covered=tlv(0x31, ordered(*SORTED))), DECODE),
    ("attribute-values-unsorted", signed(EXTRA), DECODE),
    ("attributes-indefinite", cms(wrap=indefinite), DECODE),
    ("attribute-long-length", signed(long_length(TIME)), DECODE),
    ("attribute-constructed-string", cms(ordered(CONTENT_TYPE, SPLIT)), DECODE),
    ("attributes-empty", cms(b""), DECODE),
    ("content-type-repeated", signed(CONTENT_TYPE), DECODE),
    ("message-digest-repeated", signed(DIGEST), "invalid"),
    ("message-digest-missing", cms(ordered(CONTENT_TYPE, ESS)), "invalid"),
    ("ess-hash-only", signed(ess()), "trusted"),
    ("ess-other-hash", signed(ess(identity(), digest=b"\0" * 32)), "invalid"),
    ("ess-issuer-other-string-type", signed(ess(identity(name("F05 CMS Root", 19)))), "trusted"),
    ("ess-other-serial", signed(ess(identity(serial=SERIAL + 1))), "invalid"),
    ("ess-other-issuer", signed(ess(identity(OTHER_NAME))), "invalid"),
    ("ess-two-issuer-names", signed(ess(identity(extra=tlv(0xA4, OTHER_NAME)))), "invalid"),
    ("ess-malformed-issuer-serial", signed(ess(seq(NULL))), "invalid"),
    ("ess-policies", signed(ess(identity(), outer=seq(seq(oid("1.2.3"))))), "trusted"),
    ("ess-trailing-field", signed(ess(identity(), outer=seq(seq(oid("1.2.3"))) + NULL)), "invalid"),
    ("ess-foreign-policies", signed(ess(identity(), outer=NULL)), "invalid"),
    ("ess-repeated", signed(ESS, ESS), "invalid"),
    ("policy", signed(ESS, POLICY), "trusted"),
    ("policy-hash-null-parameters", signed(ESS, policy(seq(seq(oid(SHA + "1"), NULL), octets(b"\x11" * 32)))), "trusted"),
    ("policy-implied", signed(ESS, attribute("16.2.15", NULL)), "trusted"),
    ("policy-repeated", signed(ESS, POLICY, POLICY), DECODE),
    ("policy-two-values", signed(ESS, attribute("16.2.15", *sorted([POLICY[17:], seq(oid("1.2.3"))]))), DECODE),
    ("policy-foreign-value", signed(ESS, attribute("16.2.15", integer(1))), DECODE),
    ("policy-nested-oid", signed(ESS, attribute("16.2.15", seq(seq(oid("1.2.3"))))), DECODE),
    ("policy-hash-malformed", signed(ESS, policy(integer(1))), DECODE),
    ("policy-hash-without-value", signed(ESS, policy(seq(SHA256))), DECODE),
    ("policy-hash-foreign-parameters", signed(ESS, policy(seq(seq(oid(SHA + "1"), integer(1)), octets(b"\x11" * 32)))), DECODE),
    ("policy-trailing-field", signed(ESS, policy(POLICY_HASH, QUALIFIER, NULL)), DECODE),
    ("digest-null-parameters", cms(digest=seq(oid(SHA + "1"), NULL)), "trusted"),
    ("digest-foreign-parameters", cms(digest=seq(oid(SHA + "1"), integer(1))), DECODE),
    ("digest-trailing-field", cms(digest=seq(oid(SHA + "1"), NULL, NULL)), DECODE),
    ("digests-foreign-parameters", cms(digests=seq(oid(SHA + "1"), integer(1))), DECODE),
    ("digests-not-listed", cms(digests=seq(oid(SHA + "2"))), "trusted"),
    ("signature-other-hash", cms(algorithm=ECDSA + "3", function=hashes.SHA384()), "invalid"),
    ("signature-foreign-parameters", cms(parameters=NULL), "invalid"),
    ("chain-through-intermediate", issued(MIDDLE), "trusted"),
    ("chain-decoy-before", issued(DECOYS[0], MIDDLE), "trusted"),
    ("chain-decoys-around", issued(DECOYS[0], MIDDLE, DECOYS[1]), "trusted"),
    ("chain-decoys-only", issued(*DECOYS), "valid"),
    ("chain-rekeyed-issuer-before", issued(REKEYED, MIDDLE), "trusted"),
    ("chain-rekeyed-issuer-after", issued(MIDDLE, REKEYED), "trusted"),
    ("chain-rekeyed-issuer-only", issued(REKEYED), "valid"),
    ("chain-31-same-name-issuers-before", issued(*CROWD[:31], MIDDLE), "trusted"),
    ("chain-32-same-name-issuers-before", issued(*CROWD, MIDDLE), "valid"),
    ("chain-other-key-identifier", cms(None, sid=seq(MIDDLE_NAME, integer(SERIAL)), certificates=IDENTIFYING + OTHER_IDENTIFIER), "trusted"),
    ("chain-server-certificate", cms(None, certificates=SERVER), "valid"),
    ("version-three-with-issuer", cms(version=3), "trusted"),
    ("signer-folded-issuer-first", cms(None, certificates=RECASED + LEAF), "trusted"),
    ("signer-folded-issuer-last", cms(None, certificates=LEAF + RECASED), "trusted"),
    ("signer-folded-issuer-with-attributes", signed(certificates=RECASED + LEAF), "trusted"),
    ("signer-folded-issuer-with-ess", cms(certificates=RECASED + LEAF), "trusted"),
    ("signer-folded-issuer-only", cms(None, certificates=RECASED), "invalid"),
    ("signer-no-exact-issuer", cms(None, sid=seq(SHOUTED_NAME, integer(SERIAL)), certificates=RECASED + LEAF), "trusted"),
    ("signer-exact-issuer-reused", cms(None, certificates=REISSUED[0] + LEAF), "trusted"),
    ("signer-exact-issuer-reused-with-ess", cms(certificates=REISSUED[0] + LEAF), "trusted"),
    ("signer-31-reused-before", cms(None, certificates=b"".join(REISSUED[:31]) + LEAF), "trusted"),
    ("signer-32-reused-before", cms(None, certificates=b"".join(REISSUED) + LEAF), "cms.UNSUPPORTED_ALGORITHM"),
    ("signer-other-content", cms(None, certificates=RECASED + LEAF, covered=b"other"), "invalid"),
    *(case for curve in CURVES for case in point_cases(*curve)),
    ("key-compressed-off-curve", cms(None, certificates=OFF_CURVE_KEY), "cms.UNSUPPORTED_ALGORITHM"),
    ("key-unsupported-curve", cms(None, certificates=UNSUPPORTED_KEY), "cms.UNSUPPORTED_ALGORITHM"),
]


def openssl(der):
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder)
        (path / "content").write_bytes(CONTENT)
        (path / "cms").write_bytes(der)
        subprocess.run(["openssl", "x509", "-inform", "DER", "-out", path / "root"], input=ROOT, check=True)
        found = subprocess.run(
            ["openssl", "cms", "-verify", "-cades", "-binary", "-inform", "DER", "-in", path / "cms",
             "-content", path / "content", "-CAfile", path / "root", "-attime", str(AT),
             "-purpose", "any", "-out", path / "out"],
            capture_output=True,
        )
    return "ok" if found.returncode == 0 else "rejected"


print("content", CONTENT.hex())
print("at", AT)
print("root", ROOT.hex())
for label, der, verdict in CASES:
    print("case", label, der.hex(), verdict, openssl(der))
