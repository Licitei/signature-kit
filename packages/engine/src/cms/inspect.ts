import { Clock, Effect, Schema } from "effect";
import type { CodecsService } from "../wasm/codecs.js";
import { CmsError, CmsErrorCodeValue, CmsOid, CmsOperationValue } from "./config.js";
import { verifyIcpBrasilPolicyHash } from "./icp-brasil.js";
import * as Traced from "../tracing.js";

const InspectDetachedSignedDataInputSchema = Schema.Struct({
  cms: Schema.Uint8Array,
});
type InspectDetachedSignedDataInput = (typeof InspectDetachedSignedDataInputSchema)["Type"];

export const unpadSignedData = (padded: Uint8Array, codecs: CodecsService) =>
  codecs.unpad(padded, CmsOperationValue.parse);

export const inspectDetachedSignedData = Effect.fn(function* (
  input: InspectDetachedSignedDataInput,
  codecs: CodecsService,
) {
  const valid = yield* Schema.decodeUnknownEffect(InspectDetachedSignedDataInputSchema)(input).pipe(
    Effect.mapError(
      (issue) =>
        new CmsError({
          code: CmsErrorCodeValue.decodeError,
          operation: CmsOperationValue.attributes,
          schemaName: "InspectDetachedSignedDataInput",
          issueMessage: String(issue),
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
  };
}, Traced.withSpan(CmsOperationValue.parse));
