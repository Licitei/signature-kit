"""Regenerates cases.manifest: python3 generate.py > cases.manifest"""

import base64
import datetime
import hashlib
import subprocess
import tempfile
from pathlib import Path

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec

AT = 1_770_000_000
DAY = 86_400
ECDSA_SHA256 = "1.2.840.10045.4.3.2"
SHA1 = "1.3.14.3.2.26"
KP = "1.3.6.1.5.5.7.3."
EMAIL, CLIENT, SERVER, STAMPING, OCSP_SIGNING, DOCUMENT = (
    KP + number for number in ("4", "2", "1", "8", "9", "36")
)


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


def moment(seconds, form="%y%m%d%H%M%SZ", tag=23):
    stamp = datetime.datetime.fromtimestamp(seconds, datetime.timezone.utc)
    return tlv(tag, stamp.strftime(form).encode())


def general(seconds):
    return moment(seconds, "%Y%m%d%H%M%SZ", 24)


def name(*attributes):
    return seq(
        *(
            tlv(0x31, seq(oid(kind), tlv(tag, value if isinstance(value, bytes) else value.encode())))
            for kind, tag, value in attributes
        )
    )


def common(value, tag=12, encoding="utf-8"):
    return name(("2.5.4.6", 19, "BR"), ("2.5.4.3", tag, value.encode(encoding)))


def key(secret):
    return ec.derive_private_key(secret, ec.SECP256R1())


def spki(private):
    return private.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )


def key_hash(private):
    point = private.public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    return hashlib.sha1(point).digest()


def signed(tbs, private):
    signature = private.sign(tbs, ec.ECDSA(hashes.SHA256(), deterministic_signing=True))
    return seq(tbs, seq(oid(ECDSA_SHA256)), tlv(3, b"\0", signature))


def extension(kind, value, critical=False):
    return seq(oid(kind), tlv(1, b"\xff") if critical else b"", tlv(4, value))


def usage(octet, critical=True):
    unused = (octet & -octet).bit_length() - 1 if octet else 0
    return extension("2.5.29.15", tlv(3, bytes([unused, octet])), critical)


def purposes(*values, critical=False):
    return extension("2.5.29.37", seq(*map(oid, values)), critical)


def certificate(subject, holder, issuer, signer, serial, extensions, until=AT + 900 * DAY, start=AT - 100 * DAY):
    return signed(
        seq(
            tlv(0xA0, integer(2)),
            integer(serial),
            seq(oid(ECDSA_SHA256)),
            issuer,
            seq(moment(start), moment(until)),
            subject,
            spki(holder),
            tlv(0xA3, seq(*extensions)),
        ),
        signer,
    )


CA = [extension("2.5.29.19", seq(tlv(1, b"\xff")), True), usage(0x06)]
SIGN = usage(0xE0)
ROOT_KEY, OTHER_KEY, MIDDLE_KEY, LEAF_KEY, RESPONDER_KEY = map(key, range(11, 16))
ROOT_NAME = common("F05 Root CA")
MIDDLE_NAME = common("F05 Issuing  CA")
LEAF_NAME = common("F05 Holder:00000000191")
CERTIFICATES = {}
CASES = []


def add(label, der):
    CERTIFICATES[label] = der
    return label


def leaf(label, *extensions, issuer=MIDDLE_NAME, serial=5):
    der = certificate(LEAF_NAME, LEAF_KEY, issuer, MIDDLE_KEY, serial, extensions)
    return add(label, der)


ROOT = add("root", certificate(ROOT_NAME, ROOT_KEY, ROOT_NAME, ROOT_KEY, 1, CA))
OTHER = add("other", certificate(common("F05 Other CA"), OTHER_KEY, common("F05 Other CA"), OTHER_KEY, 1, CA))
ISSUER = [CA[0], usage(0x86)]
MIDDLE = add("middle", certificate(MIDDLE_NAME, MIDDLE_KEY, ROOT_NAME, ROOT_KEY, 2, ISSUER))


def armor(der):
    body = base64.encodebytes(der).decode()
    return f"-----BEGIN CERTIFICATE-----\n{body}-----END CERTIFICATE-----\n"


def openssl(leaf_name, candidates, usage_name, roots):
    with tempfile.TemporaryDirectory() as folder:
        def pem(label, members):
            path = Path(folder, label)
            path.write_text("".join(armor(CERTIFICATES[member]) for member in members))
            return str(path)

        command = ["openssl", "verify", "-attime", str(AT)]
        command += ["-purpose", {"signing": "smimesign", "timestamp": "timestampsign"}[usage_name]]
        command += ["-CAfile", pem("root", roots), "-no-CApath", "-no-CAstore"]
        command += ["-untrusted", pem("candidates", candidates), pem("leaf", [leaf_name])]
        return "ok" if subprocess.run(command, capture_output=True).returncode == 0 else "fail"


def path(label, expected, *extensions, usage_name="signing", candidates=(MIDDLE,), issuer=MIDDLE_NAME, roots=("root",)):
    leaf(label, *extensions, issuer=issuer)
    CASES.append(
        ["path", label, usage_name, label, ",".join(candidates), ",".join(roots), expected,
         openssl(label, candidates, usage_name, roots)]
    )


path("icp-brasil-profile", "ok", SIGN, purposes(CLIENT, EMAIL))
path("no-eku", "ok", SIGN)
path("eku-critical-email", "ok", SIGN, purposes(EMAIL, critical=True))
path("eku-critical-client", "ok", SIGN, purposes(CLIENT, critical=True))
path("eku-critical-document", "ok", SIGN, purposes(DOCUMENT, critical=True))
path("eku-critical-any", "ok", SIGN, purposes("2.5.29.37.0", critical=True))
path("eku-critical-server", "signingKeyUsageMissing", SIGN, purposes(SERVER, critical=True))
path("eku-critical-stamping", "signingKeyUsageMissing", SIGN, purposes(STAMPING, critical=True))
path("eku-critical-ocsp", "signingKeyUsageMissing", SIGN, purposes(OCSP_SIGNING, critical=True))
path("eku-server", "signingKeyUsageMissing", SIGN, purposes(SERVER))
path("eku-stamping", "signingKeyUsageMissing", SIGN, purposes(STAMPING))
path("eku-server-and-client", "ok", SIGN, purposes(SERVER, CLIENT))
path("eku-any", "ok", SIGN, purposes("2.5.29.37.0"))
path("stamping-critical", "ok", usage(0xC0), purposes(STAMPING, critical=True), usage_name="timestamp")
path("stamping-server", "signingKeyUsageMissing", usage(0xC0), purposes(SERVER, critical=True), usage_name="timestamp")
path("usage-encipherment-only", "signingKeyUsageMissing", usage(0x20))
path("usage-empty", "signingKeyUsageMissing", usage(0))

for label, expected, extra in [
    ("middle-eku-email", "ok", purposes(EMAIL, critical=True)),
    ("middle-eku-server", "unsupportedExtension", purposes(SERVER, critical=True)),
    ("middle-eku-server-optional", "ok", purposes(SERVER)),
]:
    add(label, certificate(MIDDLE_NAME, MIDDLE_KEY, ROOT_NAME, ROOT_KEY, 3, [*CA, extra]))
    path("under-" + label, expected, SIGN, candidates=(label,))

POLICY = oid("2.16.76.1.2.1.10")
CPS = seq(oid("1.3.6.1.5.5.7.2.1"), tlv(22, b"http://example.test/dpc.pdf"))
NOTICE = seq(oid("1.3.6.1.5.5.7.2.2"), seq())
for label, expected, qualifiers in [
    ("policy-critical", "ok", b""),
    ("policy-critical-cps", "ok", seq(CPS)),
    ("policy-critical-notice", "ok", seq(NOTICE, CPS)),
    ("policy-critical-qualifier", "unsupportedExtension", seq(CPS, seq(oid("1.2.3.4"), tlv(5)))),
]:
    path(label, expected, SIGN, extension("2.5.29.32", seq(seq(POLICY, qualifiers)), True))
path("policy-qualifier", "ok", SIGN,
     extension("2.5.29.32", seq(seq(POLICY, seq(seq(oid("1.2.3.4"), tlv(5)))))))

URI = tlv(0x86, b"http://example.test/lcr.crl")
FULL = tlv(0xA0, tlv(0xA0, URI))
for label, expected, point in [
    ("cdp-critical", "ok", seq(FULL)),
    ("cdp-critical-reasons", "unsupportedExtension", seq(FULL, tlv(0x81, b"\x06\x40"))),
    ("cdp-critical-issuer", "unsupportedExtension", seq(FULL, tlv(0xA2, tlv(0xA4, ROOT_NAME)))),
    ("cdp-critical-directory", "unsupportedExtension", seq(tlv(0xA0, tlv(0xA0, tlv(0xA4, ROOT_NAME))))),
    ("cdp-critical-relative", "unsupportedExtension",
     seq(tlv(0xA0, tlv(0xA1, seq(oid("2.5.4.3"), tlv(12, b"lcr")))))),
]:
    path(label, expected, SIGN, extension("2.5.29.31", seq(point), True))
path("cdp-reasons", "ok", SIGN, extension("2.5.29.31", seq(seq(FULL, tlv(0x81, b"\x06\x40")))))

path("dn-case", "ok", SIGN, issuer=common("f05 ISSUING  ca"))
path("dn-spaces", "ok", SIGN, issuer=common("  F05 Issuing CA "))
path("dn-printable", "ok", SIGN, issuer=common("F05 Issuing  CA", 19))
path("dn-bmp", "ok", SIGN, issuer=seq(
    tlv(0x31, seq(oid("2.5.4.6"), tlv(19, b"BR"))),
    tlv(0x31, seq(oid("2.5.4.3"), tlv(30, "F05 Issuing CA".encode("utf-16-be"))))))
path("dn-joined-words", "issuerNotFound", SIGN, issuer=common("F05 IssuingCA"))
TELETEX = tuple(
    add(label, certificate(common(text, 20, "latin-1"), MIDDLE_KEY, ROOT_NAME, ROOT_KEY, serial, CA))
    for label, text, serial in [("teletex", "F05 S\u00c3O CA", 13), ("teletex-other", "F05 S\u00d5O CA", 14)]
)
path("dn-teletex", "ok", SIGN, issuer=common("F05 S\u00c3O CA"), candidates=TELETEX[:1])
path("dn-teletex-case", "ok", SIGN, issuer=common("f05 s\u00e3o ca", 20, "latin-1"), candidates=TELETEX[:1])
path("dn-teletex-same", "ok", SIGN, issuer=common("F05 S\u00c3O CA", 20, "latin-1"), candidates=TELETEX[:1])
path("dn-teletex-other-accent", "issuerNotFound", SIGN, issuer=common("F05 S\u00c3O CA"), candidates=TELETEX[1:])
path("dn-extra-attribute", "issuerNotFound", SIGN, issuer=name(
    ("2.5.4.6", 19, "BR"), ("2.5.4.3", 12, "F05 Issuing CA"), ("2.5.4.10", 12, "X")))
path("dn-order", "issuerNotFound", SIGN, issuer=name(
    ("2.5.4.3", 12, "F05 Issuing CA"), ("2.5.4.6", 19, "BR")))
path("dn-other-type", "issuerNotFound", SIGN, issuer=name(
    ("2.5.4.6", 19, "BR"), ("2.5.4.10", 12, "F05 Issuing CA")))
ACCENTED = common("F05 S\u00c3O CA")
add("accented", certificate(ACCENTED, MIDDLE_KEY, ROOT_NAME, ROOT_KEY, 4, CA))
path("dn-accent", "ok", SIGN, issuer=common("f05 s\u00c3o ca"), candidates=("accented",))
path("dn-accent-case", "ok", SIGN, issuer=common("F05 S\u00e3O CA"), candidates=("accented",))
LETTERS = "\u00c0\u00c1\u00c2\u00c3\u00c7\u00c9\u00ca\u00cd\u00d3\u00d4\u00d5\u00da\u00dc\u00de"
PORTUGUESE = common(f"AC INFORMA\u00c7\u00d5ES S\u00c3O JO\u00c3O {LETTERS}")
add("portuguese", certificate(PORTUGUESE, MIDDLE_KEY, ROOT_NAME, ROOT_KEY, 8, CA))
SPOKEN = f"ac informa\u00e7\u00f5es s\u00e3o jo\u00e3o {LETTERS.lower()}"
path("dn-portuguese-utf8", "ok", SIGN, issuer=common(SPOKEN), candidates=("portuguese",))
path("dn-portuguese-bmp", "ok", SIGN, issuer=common(SPOKEN, 30, "utf-16-be"), candidates=("portuguese",))
path("dn-portuguese-universal", "ok", SIGN, issuer=common(SPOKEN, 28, "utf-32-be"), candidates=("portuguese",))
path("dn-portuguese-unaccented", "issuerNotFound", SIGN,
     issuer=common(SPOKEN.replace("\u00e7", "c")), candidates=("portuguese",))
SYMBOLS = common("F05 \u00d7 \u00df CA")
add("symbols", certificate(SYMBOLS, MIDDLE_KEY, ROOT_NAME, ROOT_KEY, 9, CA))
path("dn-multiplication-sign", "ok", SIGN, issuer=common("f05 \u00d7 \u00df ca"), candidates=("symbols",))
path("dn-division-sign", "issuerNotFound", SIGN, issuer=common("F05 \u00f7 \u00df CA"), candidates=("symbols",))
path("dn-y-diaeresis", "issuerNotFound", SIGN, issuer=common("F05 \u00d7 \u00ff CA"), candidates=("symbols",))
path("dn-decomposed-accent", "issuerNotFound", SIGN, issuer=common("F05 SA\u0303O CA"), candidates=("accented",))
INVALID = seq(tlv(0x31, seq(oid("2.5.4.3"), tlv(12, b"F05 \xff CA"))))
add("invalid-text", certificate(INVALID, MIDDLE_KEY, ROOT_NAME, ROOT_KEY, 6, CA))
path("dn-invalid-same", "ok", SIGN, issuer=INVALID, candidates=("invalid-text",))
path("dn-invalid-other", "issuerNotFound", SIGN,
     issuer=seq(tlv(0x31, seq(oid("2.5.4.3"), tlv(12, b"F05 \xfe CA")))), candidates=("invalid-text",))

CROWD = common("F05 Crowd CA")
SAME_NAME = tuple(
    add(f"crowd-{number}", certificate(CROWD, MIDDLE_KEY, CROWD, MIDDLE_KEY, number, CA))
    for number in range(1, 21)
)
path("crowd-without-root", "searchLimitReached", SIGN, issuer=CROWD, candidates=SAME_NAME)
path("crowd-with-expired-root", "searchLimitReached", SIGN, issuer=CROWD, candidates=SAME_NAME,
     roots=(add("crowd-expired-root", certificate(CROWD, ROOT_KEY, CROWD, ROOT_KEY, 21, CA, AT - DAY)),))


def authority(private):
    return extension("2.5.29.35", seq(tlv(0x80, key_hash(private))))


CROWD_ROOT = add("crowd-root", certificate(
    CROWD, ROOT_KEY, CROWD, ROOT_KEY, 22, [*CA, extension("2.5.29.14", tlv(4, key_hash(ROOT_KEY)))]))
path("crowd-over-path-limit", "okIncomplete", SIGN, issuer=CROWD, candidates=SAME_NAME, roots=(CROWD_ROOT,))
UNRELATED = tuple(
    add(f"unrelated-{number}", certificate(CROWD, MIDDLE_KEY, CROWD, MIDDLE_KEY, number, [*CA, authority(OTHER_KEY)]))
    for number in range(1, 8)
)
path("crowd-other-identifiers", "okIncomplete", SIGN, authority(ROOT_KEY),
     issuer=CROWD, candidates=UNRELATED, roots=(CROWD_ROOT,))
path("crowd-within-limits", "ok", SIGN, authority(ROOT_KEY),
     issuer=CROWD, candidates=UNRELATED[:3], roots=(CROWD_ROOT,))
LOOP = common("F05 Loop CA")
LOOPS = (
    add("loop-entry", certificate(CROWD, MIDDLE_KEY, LOOP, MIDDLE_KEY, 23, CA)),
    *(add(f"loop-{number}", certificate(LOOP, MIDDLE_KEY, LOOP, MIDDLE_KEY, number, CA)) for number in range(1, 9)),
)
path("crowd-over-visit-limit", "okIncomplete", SIGN, authority(ROOT_KEY),
     issuer=CROWD, candidates=LOOPS, roots=(CROWD_ROOT,))
path("crowd-visits-within-limit", "ok", SIGN, authority(ROOT_KEY),
     issuer=CROWD, candidates=LOOPS[:4], roots=(CROWD_ROOT,))
REKEYED_ID = add("rekeyed-identifier", certificate(
    MIDDLE_NAME, MIDDLE_KEY, ROOT_NAME, ROOT_KEY, 15, [*ISSUER, extension("2.5.29.14", tlv(4, b"replacement"))]))
path("other-key-identifier", "ok", SIGN, authority(MIDDLE_KEY), candidates=(REKEYED_ID,))

FORGED_KEY = key(16)


def alternatives(label, expected, candidates, holder="no-eku"):
    CASES.append(["alternatives", label, holder, ",".join(candidates), "root", expected])


FORGED = add("forged", certificate(MIDDLE_NAME, FORGED_KEY, ROOT_NAME, FORGED_KEY, 1, ISSUER))
EXPIRED = add("expired", certificate(MIDDLE_NAME, FORGED_KEY, ROOT_NAME, FORGED_KEY, 7, ISSUER, AT - DAY))
alternatives("one-issuer", "middle", (MIDDLE,))
alternatives("forged-first", "forged,middle", (FORGED, MIDDLE))
alternatives("forged-last", "middle,forged", (MIDDLE, FORGED))
alternatives("forged-expired", "middle", (EXPIRED, MIDDLE))
CASE_CHANGED = add("case-changed", certificate(
    common("F05 issuing  ca"), FORGED_KEY, ROOT_NAME, FORGED_KEY, 10, ISSUER))
LATER = add("later", certificate(
    MIDDLE_NAME, FORGED_KEY, ROOT_NAME, FORGED_KEY, 11, ISSUER, start=AT - DAY))
IDENTIFIED = add("identified", certificate(
    common("F05 issuing  ca"), MIDDLE_KEY, ROOT_NAME, ROOT_KEY, 12,
    [*ISSUER, extension("2.5.29.14", tlv(4, key_hash(MIDDLE_KEY)))], start=AT - DAY))
leaf("with-authority-key", SIGN, authority(MIDDLE_KEY))
alternatives("exact-name-before-case-change", "middle,case-changed", (CASE_CHANGED, MIDDLE))
alternatives("valid-at-issue-before-later", "middle,later", (LATER, MIDDLE))
alternatives("exact-name-before-valid-at-issue", "later,case-changed", (CASE_CHANGED, LATER))
alternatives("key-identifier-before-exact-name", "identified,middle", (MIDDLE, IDENTIFIED), "with-authority-key")

alternatives("other-key-identifier-last", "identified,middle,rekeyed-identifier",
             (REKEYED_ID, MIDDLE, IDENTIFIED), "with-authority-key")

SIGNER = leaf("signer", SIGN)
FOLDED = leaf("signer-folded", SIGN, issuer=common("f05 issuing ca"))


def entry(serial, *extensions):
    return seq(serial, moment(AT - 5 * DAY), seq(*extensions) if extensions else b"")


def crl(label, expected, entries=(), version=integer(1), issuer=MIDDLE_NAME, private=MIDDLE_KEY,
        extensions=(), start=AT - DAY, end=AT + DAY, signer=SIGNER, authority=MIDDLE):
    tbs = seq(
        version, seq(oid(ECDSA_SHA256)), issuer, moment(start), moment(end) if end else b"",
        seq(*entries) if entries else b"",
        tlv(0xA0, seq(*extensions)) if extensions else b"",
    )
    CASES.append(["crl", label, signer, authority, signed(tbs, private).hex(), expected])


REASON = extension("2.5.29.21", tlv(10, b"\x01"))
NUMBER = extension("2.5.29.20", integer(7))
crl("crl-good", "good", [entry(integer(6))], extensions=[NUMBER])
crl("crl-revoked", "revoked", [entry(integer(5), REASON)], extensions=[NUMBER])
crl("crl-revoked-padded-serial", "revoked", [entry(tlv(2, b"\0\5"), REASON)])
crl("crl-revoked-wide-serial", "revoked", [entry(tlv(2, bytes(9) + b"\5"))])
crl("crl-other-padded-serial", "good", [entry(tlv(2, b"\0\6"))])
crl("crl-revoked-bad-reason", "revoked", [entry(integer(5), extension("2.5.29.21", tlv(2, b"\x01")))])
crl("crl-v1", "good", version=b"")
crl("crl-v1-revoked", "revoked", [entry(integer(5))], version=b"")
crl("crl-v1-extensions", "malformedEvidence", version=b"", extensions=[NUMBER])
crl("crl-v1-entry-extensions", "malformedEvidence", [entry(integer(6), REASON)], version=b"")
crl("crl-explicit-v1", "malformedEvidence", version=integer(0))
crl("crl-v3", "malformedEvidence", version=integer(2))
crl("crl-empty-issuer", "malformedEvidence", issuer=seq())
crl("crl-inverted-interval", "outsideValidity", start=AT + DAY, end=AT - DAY)
crl("crl-open-ended", "good", start=AT - 6 * DAY, end=None)
crl("crl-open-ended-stale", "outsideValidity", start=AT - 8 * DAY, end=None)
crl("crl-open-ended-later", "good", start=AT + 30 * DAY, end=None)
crl("crl-issuer-case", "good", issuer=common("f05 issuing ca"))
crl("crl-signer-issuer-case", "revoked", [entry(integer(5))], signer=FOLDED)
crl("crl-other-issuer", "certificateMismatch", issuer=ROOT_NAME)
crl("crl-unrelated-authority", "certificateMismatch", issuer=common("F05 Other CA"),
    private=OTHER_KEY, authority=OTHER)

NOCHECK = extension("1.3.6.1.5.5.7.48.1.5", tlv(5))
UNKNOWN = extension("1.2.3.4.5", tlv(5), True)
RESPONDER_NAME = common("F05 Responder")


def responder(issuer=MIDDLE_NAME, extensions=(), until=AT + 900 * DAY):
    return certificate(RESPONDER_NAME, RESPONDER_KEY, issuer, MIDDLE_KEY, 9,
                       [usage(0x80), purposes(OCSP_SIGNING), *extensions], until)


def ocsp(label, expected, serial=integer(5), version=b"", parameters=tlv(5), status=tlv(0x80),
         delegate=None, issuer_name=MIDDLE_NAME, signer=SIGNER, produced=AT - 60,
         start=AT - 3600, end=AT + 3600, responder_name=None, authority=MIDDLE):
    identity = seq(
        seq(oid(SHA1), parameters),
        tlv(4, hashlib.sha1(issuer_name).digest()),
        tlv(4, key_hash(MIDDLE_KEY)),
        serial,
    )
    single = seq(identity, status, general(start), tlv(0xA0, general(end)) if end else b"")
    by = responder_name or (RESPONDER_NAME if delegate else MIDDLE_NAME)
    data = seq(version, tlv(0xA1, by), general(produced), seq(single))
    private = RESPONDER_KEY if delegate else MIDDLE_KEY
    signature = private.sign(data, ec.ECDSA(hashes.SHA256(), deterministic_signing=True))
    basic = seq(data, seq(oid(ECDSA_SHA256)), tlv(3, b"\0", signature),
                tlv(0xA0, seq(delegate)) if delegate else b"")
    CASES.append(["ocsp", label, signer, authority, basic.hex(), expected])


REVOKED = tlv(0xA1, general(AT - 5 * DAY), tlv(0xA0, tlv(10, b"\x01")))
ocsp("ocsp-good", "good:1")
ocsp("ocsp-revoked", "revoked:1", status=REVOKED)
ocsp("ocsp-revoked-padded-serial", "revoked:1", serial=tlv(2, b"\0\5"), status=REVOKED)
ocsp("ocsp-other-serial", "certificateMismatch", serial=integer(6))
ocsp("ocsp-absent-parameters", "good:1", parameters=b"")
ocsp("ocsp-foreign-parameters", "certificateMismatch", parameters=integer(1))
ocsp("ocsp-explicit-v1", "good:1", version=tlv(0xA0, integer(0)))
ocsp("ocsp-v2", "malformedEvidence", version=tlv(0xA0, integer(1)))
ocsp("ocsp-inverted-interval", "outsideValidity", start=AT + 3600, end=AT - 3600)
ocsp("ocsp-open-ended", "good:1", start=AT - 6 * DAY, end=None)
ocsp("ocsp-open-ended-stale", "outsideValidity", start=AT - 8 * DAY, end=None)
ocsp("ocsp-open-ended-later", "good:1", start=AT + 30 * DAY, end=None, produced=AT + 31 * DAY)
ocsp("ocsp-responder-name-case", "good:1", responder_name=common("f05 issuing ca"))
ocsp("ocsp-other-responder", "good:0", responder_name=ROOT_NAME)
ocsp("ocsp-delegated", "good:1", delegate=responder(extensions=[NOCHECK]))
ocsp("ocsp-delegated-issuer-case", "good:1", delegate=responder(common("f05 issuing ca")))
ocsp("ocsp-delegated-other-issuer", "good:0", delegate=responder(ROOT_NAME))
ocsp("ocsp-delegated-unknown-critical", "good:0", delegate=responder(extensions=[UNKNOWN]))
ocsp("ocsp-delegated-expired", "good:0", delegate=responder(until=AT - DAY))
RENAMED = add("renamed", certificate(common("F05 Renamed CA"), MIDDLE_KEY, ROOT_NAME, ROOT_KEY, 8, ISSUER))
ocsp("ocsp-renamed-authority", "certificateMismatch", authority=RENAMED)

RSA = "1.2.840.113549.1.1.1"
MODULUS = (1 << 2047) + (1 << 1024) + 1
EC = seq(oid("1.2.840.10045.2.1"), oid("1.2.840.10045.3.1.7"))
POINT = spki(LEAF_KEY)[-65:]



def wide_points(label, expected, curve, curve_oid):
    public = ec.derive_private_key(17, curve).public_key()
    forms = serialization.PublicFormat
    full, narrow = (
        public.public_bytes(serialization.Encoding.X962, form)
        for form in (forms.UncompressedPoint, forms.CompressedPoint)
    )
    algorithm = seq(oid("1.2.840.10045.2.1"), oid(curve_oid))
    return [
        (label, expected, algorithm, full),
        (label + "-compressed", expected, algorithm, narrow),
        (label + "-hybrid", expected, algorithm, bytes([6 + full[-1] % 2]) + full[1:]),
        (label + "-compressed-truncated", "unsupported", algorithm, narrow[:-1]),
    ]


for label, expected, algorithm, bits in [
    ("rsa", "rsa:2048", seq(oid(RSA), tlv(5)), seq(integer(MODULUS), integer(65537))),
    ("rsa-exponent-three", "rsa:2048", seq(oid(RSA), tlv(5)), seq(integer(MODULUS), integer(3))),
    ("rsa-zero-modulus", "unsupported", seq(oid(RSA), tlv(5)), seq(integer(0), integer(65537))),
    ("rsa-even-modulus", "unsupported", seq(oid(RSA), tlv(5)), seq(integer(MODULUS - 1), integer(65537))),
    ("rsa-exponent-one", "unsupported", seq(oid(RSA), tlv(5)), seq(integer(MODULUS), integer(1))),
    ("rsa-even-exponent", "unsupported", seq(oid(RSA), tlv(5)), seq(integer(MODULUS), integer(65536))),
    ("ec", "ec:256", EC, POINT),
    ("ec-compressed", "ec:256", EC, b"\x02" + POINT[1:33]),
    ("ec-compressed-truncated", "unsupported", EC, b"\x02" + POINT[1:32]),
    ("ec-compressed-tag-wide-point", "unsupported", EC, b"\x02" + POINT[1:]),
    ("ec-uncompressed-tag-narrow-point", "unsupported", EC, POINT[:33]),
    ("ec-hybrid", "ec:256", EC, bytes([6 + POINT[-1] % 2]) + POINT[1:]),
    ("ec-unknown-point-tag", "unsupported", EC, b"\x05" + POINT[1:]),
    ("ec-truncated", "unsupported", EC, POINT[:-1]),
    ("ec-empty", "unsupported", EC, b""),
    *wide_points("ec-384", "ec:384", ec.SECP384R1(), "1.3.132.0.34"),
    *wide_points("ec-521", "ec:521", ec.SECP521R1(), "1.3.132.0.35"),
]:
    CASES.append(["key", label, seq(algorithm, tlv(3, b"\0", bits)).hex(), expected])

print("at", AT)
for label, der in CERTIFICATES.items():
    print("certificate", label, der.hex())
for case in CASES:
    print(*case)
