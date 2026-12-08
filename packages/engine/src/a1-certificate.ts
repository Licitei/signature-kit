import { Effect, Schema } from "effect";
import { Digest, Signature, WebCrypto } from "effect/crypto";
import { BrazilianFieldsSchema } from "./certificates/config.js";
import { digestAlgorithm, HashAlgorithmSchema } from "./crypto/config.js";
import { A1Profile, LocalError } from "./rpc-signing.js";
import type { CodecsService } from "./wasm/codecs.js";
export const A1SigningProfile = Schema.Struct({
  ...A1Profile.fields,
  organization: Schema.NullOr(Schema.String),
  brazilian: BrazilianFieldsSchema,
});
export type A1SigningProfile = typeof A1SigningProfile.Type;

export const A1Hash = HashAlgorithmSchema.pick(["sha256", "sha384", "sha512"]);
export type A1Hash = (typeof A1Hash)["Type"];

export const a1Profile = Effect.fn(function* (
  der: Uint8Array,
  digest: Digest.Digest["Service"],
  codecs: CodecsService,
) {
  const [certificate, fingerprintSha256] = yield* Effect.all([
    codecs.certificate(der).pipe(
      Effect.mapError((error) =>
        error._tag === "CertificateError"
          ? new LocalError({
              code: "invalidPkcs12",
              ...(error.asn1Code === undefined ? {} : { asn1Code: error.asn1Code }),
            })
          : new LocalError({ code: "operationUnavailable", pdfCode: error.code }),
      ),
    ),
    digest.digestHex(Digest.sha256, der),
  ]);
  return {
    holderKind: certificate.holderKind,
    subjectName: certificate.subject.commonName ?? certificate.subject.raw,
    organization: certificate.subject.organization,
    brazilian: { cpf: certificate.cpf, cnpj: certificate.cnpj },
    notBefore: certificate.notBefore,
    notAfter: certificate.notAfter,
    issuerName: certificate.issuer.commonName ?? certificate.issuer.raw,
    fingerprintSha256,
  } satisfies A1SigningProfile;
});

export const signingKey = (key: CryptoKey, hash: A1Hash) =>
  Signature.privateKeyFromCryptoKey(
    Signature.rsaPkcs1v15({ hash: digestAlgorithm(hash), modulusLength: 2048 }),
    key,
  ).pipe(Effect.mapError(() => new LocalError({ code: "keyImportFailed" })));

export const importA1SigningKey = (pkcs8: Uint8Array, hash: A1Hash) =>
  Effect.gen(function* () {
    const crypto = yield* WebCrypto.WebCrypto;
    const owned = new Uint8Array(pkcs8);
    return yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.importKey(
          "pkcs8",
          owned,
          { name: "RSASSA-PKCS1-v1_5", hash: digestAlgorithm(hash).name },
          false,
          ["sign"],
        ),
      catch: () => new LocalError({ code: "keyImportFailed" }),
    }).pipe(Effect.uninterruptible, Effect.ensuring(Effect.sync(() => owned.fill(0))));
  });
