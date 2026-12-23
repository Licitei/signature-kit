"""Regenerates the fixtures: uv run --with cryptography python generate.py"""

import base64
import datetime
import json
import subprocess
import tempfile
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

HERE = Path(__file__).parent
ISSUED = datetime.datetime(2026, 12, 1, tzinfo=datetime.timezone.utc)
CROWD = 32
NAME = "AC São Paulo"
RECASED = "AC SÃO PAULO"
KEYS = [ec.derive_private_key(secret, ec.SECP256R1()) for secret in range(1, CROWD + 3)]


def common(value):
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, value)])


def certificate(subject, holder, issuer, signer, serial, extensions, start=ISSUED):
    builder = (
        x509.CertificateBuilder()
        .subject_name(common(subject))
        .issuer_name(common(issuer))
        .public_key(holder.public_key())
        .serial_number(serial)
        .not_valid_before(start)
        .not_valid_after(start + datetime.timedelta(days=3650))
    )
    for value, critical in extensions:
        builder = builder.add_extension(value, critical)
    return builder.sign(signer, hashes.SHA256(), ecdsa_deterministic=True)


def usage(*granted):
    flags = (
        "digital_signature", "content_commitment", "key_encipherment", "data_encipherment",
        "key_agreement", "key_cert_sign", "crl_sign", "encipher_only", "decipher_only",
    )
    return x509.KeyUsage(**{flag: flag in granted for flag in flags}), True


AUTHORITY = [(x509.BasicConstraints(ca=True, path_length=None), True), usage("key_cert_sign", "crl_sign")]
SIGNER = [(x509.BasicConstraints(ca=False, path_length=None), True), usage("digital_signature")]


def authority(name, number, *extensions, start=ISSUED):
    key = KEYS[number]
    return certificate(name, key, name, key, number + 1, [*AUTHORITY, *extensions], start)


def encoded(certificates):
    return [
        base64.b64encode(item.public_bytes(serialization.Encoding.DER)).decode()
        for item in certificates
    ]


def sign(content, signer, key):
    with tempfile.TemporaryDirectory() as folder:
        work = Path(folder)
        (work / "content").write_bytes(content)
        (work / "signer.pem").write_bytes(signer.public_bytes(serialization.Encoding.PEM))
        (work / "key.pem").write_bytes(
            key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
        )
        command = ["openssl", "cms", "-sign", "-cades", "-binary", "-md", "sha256", "-outform", "DER"]
        command += ["-in", "content", "-signer", "signer.pem", "-inkey", "key.pem"]
        return subprocess.run(command, cwd=work, check=True, capture_output=True).stdout


def signed_pdf(signer, key):
    hole = "0" * 4096
    ranges = "0 0000000000 0000000000 0000000000"
    objects = [
        "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] /SigFlags 3 >> >>",
        "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R] >>",
        "<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signer) /Rect [0 0 0 0] /V 5 0 R /P 3 0 R >>",
        "<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /ETSI.CAdES.detached "
        f"/ByteRange [{ranges}] /Contents <{hole}> >>",
    ]
    text = "%PDF-1.7\n"
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(text))
        text += f"{number} 0 obj\n{body}\nendobj\n"
    table = len(text)
    text += "xref\n0 6\n0000000000 65535 f \n" + "".join(f"{offset:010d} 00000 n \n" for offset in offsets)
    text += f"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{table}\n%%EOF\n"
    start = text.index(f"<{hole}>")
    stop = start + len(hole) + 2
    text = text.replace(ranges, f"0 {start:010d} {stop:010d} {len(text) - stop:010d}")
    signature = sign((text[:start] + text[stop:]).encode(), signer, key)
    return text.replace(hole, signature.hex().ljust(len(hole), "0")).encode()


issuer_key, signer_key = KEYS[CROWD], KEYS[CROWD + 1]
issuer = authority(NAME, CROWD)
signer = certificate("Signer", signer_key, NAME, issuer_key, CROWD + 2, SIGNER)
tsa_issuer = x509.load_der_x509_certificate((HERE.parent / "validation/ca.der").read_bytes())
tsa_name = tsa_issuer.subject.get_attributes_for_oid(NameOID.COMMON_NAME)[0].value
tsa_identifier = tsa_issuer.extensions.get_extension_for_class(x509.SubjectKeyIdentifier).value

(HERE / "signed.pdf").write_bytes(signed_pdf(signer, signer_key))
(HERE / "authorities.json").write_text(
    json.dumps(
        {
            "issuer": encoded([issuer])[0],
            "recased": encoded(authority(RECASED, number) for number in range(CROWD)),
            "renewed": encoded(authority(NAME, number) for number in range(CROWD)),
            "timestamp": encoded(
                authority(tsa_name, number, (tsa_identifier, False), start=tsa_issuer.not_valid_before_utc)
                for number in range(CROWD)
            ),
        },
        indent=2,
    )
    + "\n"
)
