import type { Redacted } from "effect";
import { Clock, Effect, Match, Schema } from "effect";
import { Digest, KeyFormat, Signature, WebCrypto } from "effect/crypto";
import { BrazilianFieldsSchema } from "./certificates/config.js";
import { CryptoErrorCodeValue, digestAlgorithm, HashAlgorithmSchema } from "./crypto/config.js";
import type { HashAlgorithm } from "./crypto/config.js";
import type { A1Details } from "./rpc-signing.js";
import { A1Profile, LocalError } from "./rpc-signing.js";
import type { CodecCertificate, CodecsService } from "./wasm/codecs.js";
import * as Traced from "./tracing.js";

export const A1SigningProfile = Schema.Struct({
  ...A1Profile.fields,
  serialNumber: Schema.String,
  organization: Schema.NullOr(Schema.String),
  brazilian: BrazilianFieldsSchema,
});
export type A1SigningProfile = typeof A1SigningProfile.Type;

export const a1Details = ({ brazilian, ...profile }: A1SigningProfile): A1Details => ({
  ...profile,
  ...brazilian,
  notBefore: new Date(profile.notBefore),
  notAfter: new Date(profile.notAfter),
});

export const a1PublicProfile = (profile: A1Profile): A1Profile => ({
  holderKind: profile.holderKind,
  subjectName: profile.subjectName,
  notBefore: new Date(profile.notBefore),
  notAfter: new Date(profile.notAfter),
  issuerName: profile.issuerName,
  fingerprintSha256: profile.fingerprintSha256,
});

export const validateA1Validity = Effect.fnUntraced(function* (profile: A1Profile) {
  const now = yield* Clock.currentTimeMillis;
  if (now > profile.notAfter.getTime())
    return yield* new LocalError({ code: "certificateExpired" });
  if (now < profile.notBefore.getTime())
    return yield* new LocalError({ code: "certificateNotYetValid" });
});

export const A1Hash = HashAlgorithmSchema.pick(["sha256", "sha384", "sha512"]);
export type A1Hash = (typeof A1Hash)["Type"];

export const A1KeyKind = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("rsa"), bits: Schema.Int.check(Schema.isGreaterThan(0)) }),
  Schema.Struct({
    kind: Schema.Literal("ecdsa"),
    namedCurve: Schema.Literals(["P-256", "P-384"]),
  }),
]);
export type A1KeyKind = (typeof A1KeyKind)["Type"];

export type A1SigningKey = Signature.PrivateKey<
  Signature.RsaPkcs1v15 | Signature.Ecdsa<"P-256"> | Signature.Ecdsa<"P-384">
>;

export const openA1Pkcs12 = <A, E, R>(
  bytes: Uint8Array<ArrayBuffer>,
  password: Redacted.Redacted<string>,
  codecs: CodecsService,
  use: (opened: Effect.Success<ReturnType<CodecsService["pkcs12"]>>) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | LocalError, R> =>
  Effect.uninterruptibleMask((restore) =>
    restore(codecs.module).pipe(
      Effect.andThen(codecs.pkcs12(bytes, password)),
      Effect.withTracerEnabled(false),
      Effect.ensuring(Effect.sync(() => bytes.fill(0))),
      Effect.mapError((error) =>
        error._tag === "PdfCoreError"
          ? new LocalError({ code: "operationUnavailable", pdfCode: error.code })
          : new LocalError({
              code:
                error.code === CryptoErrorCodeValue.wrongPassword
                  ? "wrongPassword"
                  : error.code === CryptoErrorCodeValue.limitExceeded
                    ? "pkcs12LimitExceeded"
                    : error.code === CryptoErrorCodeValue.unavailableContext
                      ? "operationUnavailable"
                      : "invalidPkcs12",
            }),
      ),
      Effect.tap(({ chain }) => Effect.annotateCurrentSpan("certificateCount", chain.length + 1)),
      Traced.withSpan("local.a1.parsePkcs12"),
      Effect.flatMap((opened) =>
        restore(use(opened)).pipe(Effect.ensuring(Effect.sync(() => opened.privateKey.fill(0)))),
      ),
    ),
  );

const a1KeyKind = (certificate: CodecCertificate): Effect.Effect<A1KeyKind, LocalError> => {
  const publicKey = certificate.profile.publicKey;
  if (publicKey.kind === "rsa" && publicKey.bits > 0)
    return Effect.succeed({ kind: "rsa", bits: publicKey.bits });
  if (publicKey.kind === "ec" && publicKey.bits === 256) {
    return Effect.succeed({ kind: "ecdsa", namedCurve: "P-256" });
  }
  if (publicKey.kind === "ec" && publicKey.bits === 384) {
    return Effect.succeed({ kind: "ecdsa", namedCurve: "P-384" });
  }
  return Effect.fail(new LocalError({ code: "keyImportFailed" }));
};

export const a1KeyHash = (keyKind: A1KeyKind, configured: A1Hash): A1Hash =>
  Match.value(keyKind).pipe(
    Match.withReturnType<A1Hash>(),
    Match.when({ kind: "rsa" }, () => configured),
    Match.when({ kind: "ecdsa", namedCurve: "P-256" }, () => "sha256"),
    Match.when({ kind: "ecdsa", namedCurve: "P-384" }, () => "sha384"),
    Match.exhaustive,
  );

const decodeA1Certificate = Effect.fnUntraced(function* (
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
    certificate,
    profile: {
      holderKind: certificate.holderKind,
      subjectName: certificate.subject.commonName ?? certificate.subject.raw,
      serialNumber: certificate.serialNumber,
      organization: certificate.subject.organization,
      brazilian: { cpf: certificate.cpf, cnpj: certificate.cnpj },
      notBefore: certificate.notBefore,
      notAfter: certificate.notAfter,
      issuerName: certificate.issuer.commonName ?? certificate.issuer.raw,
      fingerprintSha256,
    } satisfies A1SigningProfile,
  };
});

export const a1Profile = Effect.fn(function* (
  der: Uint8Array,
  digest: Digest.Digest["Service"],
  codecs: CodecsService,
) {
  return (yield* decodeA1Certificate(der, digest, codecs)).profile;
});

export const a1SessionCertificate = Effect.fn(function* (
  der: Uint8Array,
  digest: Digest.Digest["Service"],
  codecs: CodecsService,
) {
  const { certificate, profile } = yield* decodeA1Certificate(der, digest, codecs);
  return {
    profile,
    keyKind: yield* a1KeyKind(certificate),
    publicKeyDer: certificate.publicKeyDer,
  };
});

export const signingKey = (
  key: CryptoKey,
  hash: HashAlgorithm,
  keyKind: A1KeyKind,
): Effect.Effect<A1SigningKey, LocalError> =>
  Match.value(keyKind).pipe(
    Match.when({ kind: "rsa" }, ({ bits }) =>
      Signature.privateKeyFromCryptoKey(
        Signature.rsaPkcs1v15({ hash: digestAlgorithm(hash), modulusLength: bits }),
        key,
      ),
    ),
    Match.when({ kind: "ecdsa", namedCurve: "P-256" }, () =>
      Signature.privateKeyFromCryptoKey(Signature.ecdsaP256, key),
    ),
    Match.when({ kind: "ecdsa", namedCurve: "P-384" }, () =>
      Signature.privateKeyFromCryptoKey(Signature.ecdsaP384, key),
    ),
    Match.exhaustive,
    Effect.mapError(() => new LocalError({ code: "keyImportFailed" })),
  );

export const importA1SigningKey = Effect.fnUntraced(function* (
  pkcs8: Uint8Array,
  hash: HashAlgorithm,
  keyKind: A1KeyKind,
) {
  const crypto = yield* WebCrypto.WebCrypto;
  const owned = new Uint8Array(pkcs8);
  const algorithm =
    keyKind.kind === "rsa"
      ? { name: "RSASSA-PKCS1-v1_5", hash: digestAlgorithm(hash).name }
      : { name: "ECDSA", namedCurve: keyKind.namedCurve };
  return yield* Effect.tryPromise({
    try: () => crypto.subtle.importKey("pkcs8", owned, algorithm, false, ["sign"]),
    catch: () => new LocalError({ code: "keyImportFailed" }),
  }).pipe(Effect.uninterruptible, Effect.ensuring(Effect.sync(() => owned.fill(0))));
});

export const importA1KeyPair = Effect.fnUntraced(function* (
  pkcs8: Uint8Array,
  hash: HashAlgorithm,
  keyKind: A1KeyKind,
  publicKeyDer: Uint8Array,
) {
  const key = yield* importA1SigningKey(pkcs8, hash, keyKind);
  const privateKey = yield* signingKey(key, hash, keyKind);
  const publicKey = yield* KeyFormat.decodePublic(
    KeyFormat.spki,
    privateKey.algorithm,
    publicKeyDer,
  ).pipe(Effect.mapError(() => new LocalError({ code: "keyImportFailed" })));
  return { hash, privateKey, publicKey };
});

export const proveA1KeyPair = (
  signature: Signature.Signature["Service"],
  {
    privateKey,
    publicKey,
  }: Pick<Effect.Success<ReturnType<typeof importA1KeyPair>>, "privateKey" | "publicKey">,
  certificateDer: Uint8Array,
): Effect.Effect<void, LocalError> =>
  signature.sign(privateKey, certificateDer).pipe(
    Effect.flatMap((proof) => signature.verify(publicKey, proof, certificateDer)),
    Effect.orElseSucceed(() => false),
    Effect.flatMap((matches) =>
      matches ? Effect.void : Effect.fail(new LocalError({ code: "keyImportFailed" })),
    ),
  );

const derInteger = (component: Uint8Array): Uint8Array => {
  const start = component.findIndex(
    (byte, index) => byte !== 0 || index === component.byteLength - 1,
  );
  const magnitude = component.subarray(Math.max(0, start));
  const pad = (magnitude[0] ?? 0) >= 0x80 ? 1 : 0;
  const encoded = new Uint8Array(2 + pad + magnitude.byteLength);
  encoded[0] = 0x02;
  encoded[1] = pad + magnitude.byteLength;
  encoded.set(magnitude, 2 + pad);
  return encoded;
};

export const ecdsaRawToDer = (
  raw: Uint8Array,
): Effect.Effect<Uint8Array<ArrayBuffer>, LocalError> => {
  if (raw.byteLength === 0 || raw.byteLength % 2 !== 0) {
    return Effect.fail(new LocalError({ code: "signFailed" }));
  }
  const width = raw.byteLength / 2;
  const r = derInteger(raw.subarray(0, width));
  const s = derInteger(raw.subarray(width));
  const bodyLength = r.byteLength + s.byteLength;
  const header =
    bodyLength < 0x80 ? Uint8Array.of(0x30, bodyLength) : Uint8Array.of(0x30, 0x81, bodyLength);
  const out = new Uint8Array(header.byteLength + bodyLength);
  out.set(header, 0);
  out.set(r, header.byteLength);
  out.set(s, header.byteLength + r.byteLength);
  return Effect.succeed(out);
};
