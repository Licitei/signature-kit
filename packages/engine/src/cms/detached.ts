import { Effect, Schema } from "effect";
import { Signature, WebCrypto } from "effect/crypto";
import { digestAlgorithm } from "../crypto/config.js";
import type { CodecsService } from "../wasm/codecs.js";
import {
  CmsError,
  CmsErrorCodeValue,
  CmsOperationValue,
  DetachedSignatureOptionsSchema,
  DetachedSignerOptionsSchema,
} from "./config.js";
import type { DetachedSignatureOptions, DetachedSignerOptions } from "./config.js";

export const makeDetachedSigner = Effect.fn(CmsOperationValue.parse)(function* (
  input: DetachedSignerOptions,
  signatureService: Signature.Signature["Service"],
  codecs: CodecsService,
) {
  const options = yield* Schema.decodeUnknownEffect(DetachedSignerOptionsSchema)(input).pipe(
    Effect.mapError(
      () =>
        new CmsError({
          code: CmsErrorCodeValue.decodeError,
          operation: CmsOperationValue.parse,
        }),
    ),
  );
  const { hashAlgorithm } = options;
  const certificateDer = new Uint8Array(options.certificateDer);
  const chainDer = options.chainDer.map((der) => new Uint8Array(der));
  const signer = yield* codecs.certificate(certificateDer).pipe(
    Effect.mapError((error) =>
      error._tag === "CertificateError"
        ? new CmsError({
            code: CmsErrorCodeValue.decodeError,
            reason: "Failed to read the CMS certificates and signer identity.",
            operation: CmsOperationValue.parse,
            ...(error.asn1Code === undefined ? {} : { asn1Code: error.asn1Code }),
          })
        : error,
    ),
  );
  const publicKeyError = () =>
    new CmsError({
      code: CmsErrorCodeValue.verifyError,
      reason: "Failed to import the CMS signer RSA public key.",
      operation: CmsOperationValue.verify,
    });
  const webCrypto = yield* WebCrypto.WebCrypto;
  const cryptoKey = yield* Effect.tryPromise({
    try: () =>
      webCrypto.subtle.importKey(
        "spki",
        new Uint8Array(signer.publicKeyDer),
        { name: "RSASSA-PKCS1-v1_5", hash: digestAlgorithm(hashAlgorithm).name },
        false,
        ["verify"],
      ),
    catch: publicKeyError,
  });
  const key = yield* Signature.publicKeyFromCryptoKey(
    Signature.rsaPkcs1v15({ hash: digestAlgorithm(hashAlgorithm), modulusLength: 2048 }),
    cryptoKey,
  ).pipe(Effect.mapError(publicKeyError));

  return Effect.fnUntraced(function* (input: DetachedSignatureOptions) {
    const options = yield* Schema.decodeUnknownEffect(DetachedSignatureOptionsSchema)(input).pipe(
      Effect.mapError(
        () =>
          new CmsError({
            code: CmsErrorCodeValue.signError,
            operation: CmsOperationValue.sign,
          }),
      ),
    );
    if (options.messageDigest.byteLength !== digestAlgorithm(hashAlgorithm).outputLength) {
      return yield* new CmsError({
        code: CmsErrorCodeValue.signError,
        reason: "The message digest has the wrong length for the selected algorithm.",
        operation: CmsOperationValue.sign,
      });
    }
    const policy = options.icpBrasil;
    const { template, signedAttributes, signatureOffset, signatureLength } = yield* codecs.detached(
      {
        certificate: certificateDer,
        chain: chainDer,
        hash: hashAlgorithm,
        messageDigest: options.messageDigest,
        signingTime: options.signingTime,
        policy:
          policy === undefined
            ? undefined
            : {
                oid: policy.policyOid,
                hash: policy.policyHashAlgorithm,
                digest: policy.policyHash,
                uri: policy.policyUri,
              },
      },
      CmsOperationValue.attributes,
    );
    const end = signatureOffset + signatureLength;
    const prefix = template.subarray(0, signatureOffset);
    const suffix = template.subarray(end);

    return {
      sign: <E, R>(sign: (data: Uint8Array) => Effect.Effect<Uint8Array, E, R>) =>
        sign(new Uint8Array(signedAttributes)).pipe(
          Effect.flatMap((signature) => {
            if (signature.byteLength !== signatureLength) {
              return Effect.fail(
                new CmsError({
                  code: CmsErrorCodeValue.signError,
                  reason: "The signature length does not match the CMS signer key.",
                  operation: CmsOperationValue.sign,
                }),
              );
            }
            const cms = new Uint8Array(template);
            cms.set(signature, signatureOffset);
            return Effect.succeed(cms);
          }),
        ),
      verify: Effect.fnUntraced(function* (cms: Uint8Array) {
        if (
          cms.length < template.length ||
          !prefix.every((byte, index) => byte === cms[index]) ||
          !suffix.every((byte, index) => byte === cms[end + index]) ||
          cms.subarray(template.length).some((byte) => byte !== 0)
        )
          return false;
        const signature = cms.subarray(signatureOffset, end);
        return yield* signatureService.verify(key, signature, signedAttributes).pipe(
          Effect.mapError(
            () =>
              new CmsError({
                code: CmsErrorCodeValue.verifyError,
                reason: "Failed to verify the CMS signed attributes.",
                operation: CmsOperationValue.verify,
              }),
          ),
        );
      }),
    };
  });
});
