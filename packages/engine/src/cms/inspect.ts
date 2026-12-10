import { Clock, Effect, Schema } from "effect";
import { HashAlgorithmSchema } from "../crypto/config.js";
import type { CodecsService } from "../wasm/codecs.js";
import { CmsError, CmsErrorCodeValue, CmsOid, CmsOperationValue } from "./config.js";
import { verifyIcpBrasilPolicyHash } from "./icp-brasil.js";

export const CmsSignedAttributeSchema = Schema.Struct({
  type: Schema.NonEmptyString,
  valueOids: Schema.Array(Schema.String),
  signaturePolicyId: Schema.optional(Schema.NullOr(Schema.NonEmptyString)),
  signaturePolicyHashAlgorithm: Schema.optional(HashAlgorithmSchema),
  signaturePolicyHash: Schema.optional(Schema.Uint8Array),
  signaturePolicyHashValid: Schema.optional(Schema.Boolean),
});
export type CmsSignedAttribute = (typeof CmsSignedAttributeSchema)["Type"];

export const CmsSignedDataInspectionSchema = Schema.Struct({
  signerCommonName: Schema.NullOr(Schema.String),
  signerCertificateDer: Schema.NullOr(Schema.Uint8Array),
  signedAttributes: Schema.Array(CmsSignedAttributeSchema),
});
export type CmsSignedDataInspection = (typeof CmsSignedDataInspectionSchema)["Type"];

export const InspectDetachedSignedDataInputSchema = Schema.Struct({
  cms: Schema.Uint8Array,
});
export type InspectDetachedSignedDataInput = (typeof InspectDetachedSignedDataInputSchema)["Type"];

export const unpadSignedData = (padded: Uint8Array, codecs: CodecsService) =>
  codecs.unpad(padded, CmsOperationValue.parse);

export const inspectDetachedSignedData = Effect.fn(CmsOperationValue.parse)(function* (
  input: InspectDetachedSignedDataInput,
  codecs: CodecsService,
) {
  const valid = yield* Schema.decodeUnknownEffect(InspectDetachedSignedDataInputSchema)(input).pipe(
    Effect.mapError(
      (issue) =>
        new CmsError({
          code: CmsErrorCodeValue.decodeError,
          reason: `Invalid CMS inspection input: ${String(issue)}`,
          operation: CmsOperationValue.attributes,
        }),
    ),
  );
  const report = yield* codecs.signedData(
    { cms: valid.cms, at: new Date(yield* Clock.currentTimeMillis), inspect: true },
    CmsOperationValue.parse,
  );
  const signer = report.signer;
  if (signer === undefined) {
    return yield* new CmsError({
      code: CmsErrorCodeValue.decodeError,
      reason: "CMS SignedData does not contain a signer info.",
      operation: CmsOperationValue.parse,
    });
  }
  yield* Effect.annotateCurrentSpan({
    "signature_kit.cms.bytes": valid.cms.byteLength,
    "signature_kit.cms.signer_count": report.signerCount,
    "signature_kit.cms.certificate_count": report.certificates.length,
    "signature_kit.cms.signed_attribute_count": signer.attributes.length,
  });
  return {
    signerCommonName: signer.certificate === undefined ? null : signer.commonName,
    signerCertificateDer: signer.certificate ?? null,
    signedAttributes: signer.attributes.map((attribute) => {
      if (attribute.type !== CmsOid.signaturePolicy) {
        return {
          type: attribute.type,
          valueOids: attribute.valueOids,
          signaturePolicyId: undefined,
        };
      }
      const matchedPolicy =
        signer.policy !== undefined && signer.policy.oid === attribute.policyId
          ? signer.policy
          : undefined;
      const policyHashValid =
        attribute.policyId === null
          ? undefined
          : verifyIcpBrasilPolicyHash(
              attribute.policyId,
              matchedPolicy?.hashAlgorithm,
              matchedPolicy?.hash,
            );
      return {
        type: attribute.type,
        valueOids: attribute.valueOids,
        signaturePolicyId: attribute.policyId,
        ...(matchedPolicy?.hashAlgorithm === undefined
          ? {}
          : { signaturePolicyHashAlgorithm: matchedPolicy.hashAlgorithm }),
        ...(matchedPolicy?.hash === undefined ? {} : { signaturePolicyHash: matchedPolicy.hash }),
        ...(policyHashValid === undefined ? {} : { signaturePolicyHashValid: policyHashValid }),
      };
    }),
  } satisfies CmsSignedDataInspection;
});
