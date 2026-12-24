"""Writes strictness.manifest: `case <name> <password> <pfx hex> <expected> <openssl>`.

`expected` is `ok` or the PKCS#12 error code. `openssl` records whether
`openssl pkcs12 -info` opens the same file. Regenerate with
`python3 generate.py > strictness.manifest`.
"""

import datetime
import hashlib
import hmac
import subprocess
import tempfile

from cryptography import x509
from cryptography.hazmat.primitives import hashes, padding, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

PASSWORD = "changeit"
SALT = bytes(range(1, 9))
IV = bytes(range(16, 32))
ROUNDS = 2


def length(size):
    if size < 128:
        return bytes([size])
    body = size.to_bytes((size.bit_length() + 7) // 8, "big")
    return bytes([0x80 | len(body)]) + body


def tlv(tag, *parts):
    content = b"".join(parts)
    return bytes([tag]) + length(len(content)) + content


def seq(*parts):
    return tlv(0x30, *parts)


def integer(value):
    return tlv(2, value.to_bytes(value.bit_length() // 8 + 1, "big"))


def octets(value):
    return tlv(4, value)


def oid(dotted):
    first, second, *rest = map(int, dotted.split("."))
    out = bytearray()
    for arc in [first * 40 + second, *rest]:
        chunk = [arc & 0x7F]
        while arc := arc >> 7:
            chunk.append(arc & 0x7F | 0x80)
        out += bytes(reversed(chunk))
    return tlv(6, bytes(out))


NULL = tlv(5)
DATA = oid("1.2.840.113549.1.7.1")
ENCRYPTED = oid("1.2.840.113549.1.7.6")
SIGNED = oid("1.2.840.113549.1.7.2")
SHA256 = oid("2.16.840.1.101.3.4.2.1")
HMAC_SHA1 = seq(oid("1.2.840.113549.2.7"), NULL)
HMAC_SHA256 = seq(oid("1.2.840.113549.2.9"), NULL)
AES_128 = oid("2.16.840.1.101.3.4.1.2")


def explicit(*parts):
    return tlv(0xA0, *parts)


def private_key():
    key = ec.derive_private_key(0x5EC2E7, ec.SECP256R1())
    der = key.private_bytes(
        serialization.Encoding.DER,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "PKCS12 strictness")])
    start = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(1)
        .not_valid_before(start)
        .not_valid_after(start + datetime.timedelta(days=3650))
        .sign(key, hashes.SHA256(), ecdsa_deterministic=True)
    )
    return der, certificate.public_bytes(serialization.Encoding.DER)


KEY, CERTIFICATE = private_key()


def pbkdf2_params(*tail, rounds=ROUNDS):
    return seq(octets(SALT), integer(rounds), *tail)


def pbes2(params=None, kdf_tail=b"", scheme_tail=b"", tail=b""):
    params = pbkdf2_params(HMAC_SHA256) if params is None else params
    kdf = seq(oid("1.2.840.113549.1.5.12"), params, kdf_tail)
    return seq(
        oid("1.2.840.113549.1.5.13"),
        seq(kdf, seq(AES_128, octets(IV), scheme_tail), tail),
    )


def encrypt(plaintext, digest="sha256", rounds=ROUNDS):
    key = hashlib.pbkdf2_hmac(digest, PASSWORD.encode(), SALT, rounds, 16)
    pad = padding.PKCS7(128).padder()
    data = pad.update(plaintext) + pad.finalize()
    engine = Cipher(algorithms.AES(key), modes.CBC(IV)).encryptor()
    return engine.update(data) + engine.finalize()


def shrouded(algorithm=None, digest="sha256", tail=b"", wrapper=explicit, bag_tail=b"",
             rounds=ROUNDS):
    algorithm = pbes2(pbkdf2_params(HMAC_SHA256, rounds=rounds)) if algorithm is None else algorithm
    info = seq(algorithm, octets(encrypt(KEY, digest, rounds)), tail)
    return seq(oid("1.2.840.113549.1.12.10.1.2"), wrapper(info), bag_tail)


def certificate_bag(wrapper=explicit, tail=b""):
    value = seq(oid("1.2.840.113549.1.9.22.1"), wrapper(octets(CERTIFICATE)), tail)
    return seq(oid("1.2.840.113549.1.12.10.1.3"), explicit(value))


def data_info(content, tail=b"", wrapper=explicit):
    return seq(DATA, wrapper(octets(content)), tail)


def encrypted_info(content, version=0, content_type=DATA, outer=0x30, tail=b"", inner_tail=b""):
    info = seq(content_type, pbes2(), tlv(0x80, encrypt(content)), inner_tail)
    return seq(ENCRYPTED, explicit(tlv(outer, integer(version), info, tail)))


def mac_key(size, rounds=ROUNDS):
    password = PASSWORD.encode("utf-16-be") + b"\0\0"
    repeat = lambda value: (value * 64)[: -(-len(value) // 64) * 64]
    digest = hashlib.sha256(b"\x03" * 64 + repeat(SALT) + repeat(password)).digest()
    for _ in range(rounds - 1):
        digest = hashlib.sha256(digest).digest()
    return digest[:size]


def mac_data(content, algorithm=None, outer=0x30, info_tail=b"", tail=b"", rounds=ROUNDS):
    digest = hmac.new(mac_key(32, rounds), content, "sha256").digest()
    algorithm = seq(SHA256, NULL) if algorithm is None else algorithm
    return tlv(outer, seq(algorithm, octets(digest), info_tail), octets(SALT), integer(rounds), tail)


def pfx(infos=None, outer=0x30, safe_outer=0x30, mac=None, tail=b"", auth_tail=b"", wrapper=explicit):
    infos = infos or [encrypted_info(seq(certificate_bag())), data_info(seq(shrouded()))]
    safe = tlv(safe_outer, *infos)
    mac = {} if mac is None else mac
    authenticated = b"" if mac is False else mac_data(safe, **mac)
    return tlv(outer, integer(3), data_info(safe, auth_tail, wrapper), authenticated, tail)


def keyed(**options):
    return pfx([encrypted_info(seq(certificate_bag())), data_info(seq(shrouded(**options)))])


def certified(**options):
    return pfx([encrypted_info(seq(certificate_bag()), **options), data_info(seq(shrouded()))])


def primitive(*parts):
    return tlv(0x80, *parts)


def doubled(*parts):
    return tlv(0xA0, *parts, NULL)


ATTRIBUTE = seq(oid("1.2.840.113549.1.9.21"), tlv(0x31, octets(b"\x01")))
CORRUPTED = "crypto.CORRUPTED_FILE"
UNSUPPORTED = "crypto.UNSUPPORTED_ALGORITHM"
LIMITED = "crypto.LIMIT_EXCEEDED"
OVER_LIMIT = 1_000_001

CASES = [
    ("valid", pfx(), "ok"),
    ("valid-without-mac", pfx(mac=False), "ok"),
    ("mac-parameters-absent", pfx(mac={"algorithm": seq(SHA256)}), "ok"),
    ("key-length-matching", keyed(algorithm=pbes2(pbkdf2_params(integer(16), HMAC_SHA256))), "ok"),
    ("prf-default", keyed(algorithm=pbes2(pbkdf2_params()), digest="sha1"), "ok"),
    ("key-length-only", keyed(algorithm=pbes2(pbkdf2_params(integer(16))), digest="sha1"), "ok"),
    ("encrypted-version-2-attributes", certified(version=2, tail=tlv(0xA1, ATTRIBUTE)), CORRUPTED),
    ("bag-attributes", keyed(bag_tail=tlv(0x31, ATTRIBUTE)), "ok"),
    ("pfx-set", pfx(outer=0x31), CORRUPTED),
    ("pfx-trailing", pfx(tail=NULL), CORRUPTED),
    ("authenticated-safe-set", pfx(safe_outer=0x31), CORRUPTED),
    ("auth-safe-trailing", pfx(auth_tail=NULL), CORRUPTED),
    ("auth-safe-primitive-wrapper", pfx(wrapper=primitive), CORRUPTED),
    ("auth-safe-two-values", pfx(wrapper=doubled), CORRUPTED),
    ("mac-set", pfx(mac={"outer": 0x31}), CORRUPTED),
    ("mac-trailing", pfx(mac={"tail": NULL}), CORRUPTED),
    ("mac-digest-trailing", pfx(mac={"info_tail": NULL}), CORRUPTED),
    ("mac-foreign-parameters", pfx(mac={"algorithm": seq(SHA256, integer(1))}), CORRUPTED),
    ("encrypted-set", certified(outer=0x31), CORRUPTED),
    ("encrypted-version-1", certified(version=1), CORRUPTED),
    ("encrypted-version-0-attributes", certified(tail=tlv(0xA1, ATTRIBUTE)), CORRUPTED),
    ("encrypted-foreign-content", certified(content_type=SIGNED), CORRUPTED),
    ("encrypted-content-trailing", certified(inner_tail=NULL), CORRUPTED),
    ("certificate-primitive-wrapper", pfx([data_info(seq(certificate_bag(primitive), shrouded()))]), CORRUPTED),
    ("certificate-trailing", pfx([data_info(seq(certificate_bag(tail=NULL), shrouded()))]), CORRUPTED),
    ("key-trailing", keyed(tail=NULL), CORRUPTED),
    ("key-primitive-wrapper", keyed(wrapper=primitive), CORRUPTED),
    ("key-attributes-sequence", keyed(bag_tail=seq(ATTRIBUTE)), CORRUPTED),
    ("pbes2-trailing", keyed(algorithm=pbes2(tail=NULL)), CORRUPTED),
    ("kdf-trailing", keyed(algorithm=pbes2(kdf_tail=NULL)), CORRUPTED),
    ("scheme-trailing", keyed(algorithm=pbes2(scheme_tail=NULL)), CORRUPTED),
    ("key-length-mismatch", keyed(algorithm=pbes2(pbkdf2_params(integer(32), HMAC_SHA256))), CORRUPTED),
    ("prf-repeated", keyed(algorithm=pbes2(pbkdf2_params(HMAC_SHA1, HMAC_SHA256))), CORRUPTED),
    ("prf-before-key-length", keyed(algorithm=pbes2(pbkdf2_params(HMAC_SHA256, integer(16)))), CORRUPTED),
    ("prf-foreign-parameters", keyed(algorithm=pbes2(pbkdf2_params(seq(oid("1.2.840.113549.2.9"), integer(1))))), CORRUPTED),
    ("prf-unknown", keyed(algorithm=pbes2(pbkdf2_params(seq(oid("1.2.840.113549.2.8"), NULL)))), UNSUPPORTED),
    ("mac-rounds-over-limit", pfx(mac={"rounds": OVER_LIMIT}), LIMITED),
    ("key-rounds-over-limit", keyed(rounds=OVER_LIMIT), LIMITED),
    ("key-rounds-zero", keyed(algorithm=pbes2(pbkdf2_params(HMAC_SHA256, rounds=0))), CORRUPTED),
    ("key-rounds-negative", keyed(algorithm=pbes2(seq(octets(SALT), tlv(2, b"\xff"), HMAC_SHA256))), CORRUPTED),
    ("key-rounds-wider-than-64-bits",
     keyed(algorithm=pbes2(pbkdf2_params(HMAC_SHA256, rounds=1 << 64))), LIMITED),
    ("pbkdf2-trailing", keyed(algorithm=pbes2(pbkdf2_params(integer(16), HMAC_SHA256, NULL))), CORRUPTED),
]


def openssl(content):
    with tempfile.NamedTemporaryFile(suffix=".p12") as file:
        file.write(content)
        file.flush()
        command = ["openssl", "pkcs12", "-in", file.name, "-nodes", "-passin", f"pass:{PASSWORD}"]
        found = subprocess.run(command, capture_output=True, check=False)
        complete = b"PRIVATE KEY" in found.stdout and b"BEGIN CERTIFICATE" in found.stdout
    return "ok" if found.returncode == 0 and complete else "fail"


for case, content, expected in CASES:
    print("case", case, PASSWORD, content.hex(), expected, openssl(content))

for label, value in (
    ("password", PASSWORD.encode()),
    ("bmp-password", PASSWORD.encode("utf-16-be")),
    ("mac-key", mac_key(32)),
    ("encryption-key", hashlib.pbkdf2_hmac("sha256", PASSWORD.encode(), SALT, ROUNDS, 16)),
):
    print("secret", "valid", label, value.hex())
