import { Effect, Schema } from "effect";
import { KeyFormat, Signature } from "effect/crypto";
import { bytesEqual } from "../bytes.js";
import { digestAlgorithm } from "../crypto/config.js";
import type { CodecsService } from "../wasm/codecs.js";
import type { PdfCoreError } from "../wasm/config.js";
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
  const publicKey = signer.profile?.publicKey;
  const isEcdsa = publicKey?.kind === "ec";
  let verifyAlgorithm: Signature.RsaPkcs1v15 | Signature.Ecdsa<"P-256"> | Signature.Ecdsa<"P-384">;
  if (publicKey?.kind === "rsa") {
    verifyAlgorithm = Signature.rsaPkcs1v15({
      hash: digestAlgorithm(hashAlgorithm),
      modulusLength: publicKey.bits > 0 ? publicKey.bits : 2048,
    });
  } else if (publicKey?.kind === "ec" && publicKey.bits === 256) {
    if (hashAlgorithm !== "sha256") {
      return yield* new CmsError({
        code: CmsErrorCodeValue.unsupportedAlgorithm,
        reason: "The ECDSA signature algorithm does not match the digest algorithm.",
        operation: CmsOperationValue.parse,
      });
    }
    verifyAlgorithm = Signature.ecdsaP256;
  } else if (publicKey?.kind === "ec" && publicKey.bits === 384) {
    if (hashAlgorithm !== "sha384") {
      return yield* new CmsError({
        code: CmsErrorCodeValue.unsupportedAlgorithm,
        reason: "The ECDSA signature algorithm does not match the digest algorithm.",
        operation: CmsOperationValue.parse,
      });
    }
    verifyAlgorithm = Signature.ecdsaP384;
  } else {
    return yield* new CmsError({
      code: CmsErrorCodeValue.unsupportedAlgorithm,
      reason: "The detached CMS signer requires an RSA or ECDSA P-256/P-384 certificate.",
      operation: CmsOperationValue.parse,
    });
  }
  const key = yield* KeyFormat.decodePublic(
    KeyFormat.spki,
    verifyAlgorithm,
    new Uint8Array(signer.publicKeyDer),
  ).pipe(
    Effect.mapError(
      () =>
        new CmsError({
          code: CmsErrorCodeValue.verifyError,
          reason: "Failed to import the CMS signer public key.",
          operation: CmsOperationValue.verify,
        }),
    ),
  );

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
            if (isEcdsa) {
              return codecs.cmsFinish(template, signature, CmsOperationValue.sign).pipe(
                Effect.catchTag("PdfCoreError", () =>
                  Effect.fail(
                    new CmsError({
                      code: CmsErrorCodeValue.signError,
                      reason: "Failed to encode the ECDSA CMS SignedData.",
                      operation: CmsOperationValue.sign,
                    }),
                  ),
                ),
              );
            }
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
      verify: Effect.fnUntraced(function* (
        cms: Uint8Array,
      ): Effect.fn.Return<boolean, CmsError | PdfCoreError> {
        if (!isEcdsa) {
          if (
            cms.length < template.length ||
            !prefix.every((byte, index) => byte === cms[index]) ||
            !suffix.every((byte, index) => byte === cms[end + index]) ||
            cms.subarray(template.length).some((byte) => byte !== 0)
          ) {
            return false;
          }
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
        }
        const unpadded = yield* codecs
          .unpad(cms, CmsOperationValue.verify)
          .pipe(Effect.catchTag("CmsError", () => Effect.succeed(undefined)));
        if (unpadded === undefined) return false;
        const report = yield* codecs
          .signedData({ cms: unpadded, at: new Date(0) }, CmsOperationValue.verify)
          .pipe(Effect.catchTag("CmsError", () => Effect.succeed(undefined)));
        const signerReport = report?.signer;
        if (signerReport === undefined || signerReport.check === undefined) return false;
        const expected = yield* codecs
          .cmsFinish(template, signerReport.signature, CmsOperationValue.verify)
          .pipe(Effect.catchTag("CmsError", () => Effect.succeed(undefined)));
        if (expected === undefined || !bytesEqual(expected, unpadded)) return false;
        return yield* signatureService
          .verify(key, signerReport.check.signature, signedAttributes)
          .pipe(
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
