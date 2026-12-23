# Renewed authority fixtures

These files model a trust store that holds many certificates of one authority. All
keys and names are synthetic, and the private keys are small public constants in
`generate.py`. Use the certificates only in tests.

Run `uv run --with cryptography python generate.py` in this directory to regenerate
them. It requires OpenSSL.

- `signed.pdf` carries one valid signature. `issuer` signed the signer certificate,
  which has no authority key identifier.
- `authorities.json` holds DER certificates in base64:
  - `issuer` is the real issuer, `AC São Paulo`.
  - `renewed` has 32 certificates with the same name and other keys.
  - `recased` has 32 certificates named `AC SÃO PAULO`, with other keys.
  - `timestamp` has 32 certificates with the name, the key identifier and the start
    date of `../validation/ca.der`, and other keys. Regenerate them when that file
    changes.
