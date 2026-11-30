import { Effect } from "effect";
import { decode, oidString } from "../asn1/asn1.js";
import type { Asn1Node } from "../asn1/asn1.js";
import {
  CmsError,
  CmsErrorCodeValue,
  CmsOid,
  CmsOperationValue,
  hashAlgorithmOid,
} from "./config.js";

const TST_INFO_CONTENT_TYPE = "1.2.840.113549.1.9.16.1.4";

const universalSequence = (node: Asn1Node | undefined) =>
  node?.kind === "constructed" && node.class === "universal" && node.tag === 0x10
    ? node.children
    : undefined;

const explicitContext = (node: Asn1Node | undefined, tag: number) =>
  node?.kind === "constructed" && node.class === "context" && node.tag === tag
    ? node.children[0]
    : undefined;

const primitiveBytes = (node: Asn1Node | undefined, tag: number) =>
  node?.kind === "primitive" && node.class === "universal" && node.tag === tag
    ? node.bytes
    : undefined;

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
};

const encapsulatedTstInfo = Effect.fnUntraced(function* (contentInfo: Asn1Node) {
  const fields = universalSequence(contentInfo);
  const contentTypeNode = fields?.[0];
  if (contentTypeNode === undefined) return undefined;
  const contentType = yield* oidString(contentTypeNode).pipe(Effect.orElseSucceed(() => undefined));
  if (contentType !== CmsOid.signedData) return undefined;
  const signedData = universalSequence(explicitContext(fields?.[1], 0));
  const encapsulated = universalSequence(signedData?.[2]);
  const encapsulatedTypeNode = encapsulated?.[0];
  if (encapsulatedTypeNode === undefined) return undefined;
  const encapsulatedType = yield* oidString(encapsulatedTypeNode).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (encapsulatedType !== TST_INFO_CONTENT_TYPE) return undefined;
  return primitiveBytes(explicitContext(encapsulated?.[1], 0), 0x04);
});

const messageImprint = (tstInfo: Asn1Node) => {
  const fields = universalSequence(tstInfo);
  const imprint = universalSequence(fields?.[2]);
  const algorithm = universalSequence(imprint?.[0]);
  return {
    algorithmNode: algorithm?.[0],
    hash: primitiveBytes(imprint?.[1], 0x04),
  };
};

export const checkTimestampSha256Imprint = Effect.fn(function* (
  der: Uint8Array,
  imprint: Uint8Array,
) {
  const contentInfo = yield* decode(der).pipe(
    Effect.mapError(
      () =>
        new CmsError({
          code: CmsErrorCodeValue.timestampError,
          reason: "Failed to parse the RFC 3161 timestamp token.",
          operation: CmsOperationValue.timestamp,
        }),
    ),
  );
  const tstInfoDer = yield* encapsulatedTstInfo(contentInfo);
  if (tstInfoDer === undefined) {
    return yield* new CmsError({
      code: CmsErrorCodeValue.timestampError,
      reason: "Expected a single RFC 3161 timestamp token with TSTInfo.",
      operation: CmsOperationValue.timestamp,
    });
  }
  const tstInfo = yield* decode(tstInfoDer).pipe(
    Effect.mapError(
      () =>
        new CmsError({
          code: CmsErrorCodeValue.timestampError,
          reason: "Expected a single RFC 3161 timestamp token with TSTInfo.",
          operation: CmsOperationValue.timestamp,
        }),
    ),
  );
  const message = messageImprint(tstInfo);
  const algorithm =
    message.algorithmNode === undefined
      ? undefined
      : yield* oidString(message.algorithmNode).pipe(Effect.orElseSucceed(() => undefined));
  if (
    algorithm !== hashAlgorithmOid("sha256") ||
    message.hash === undefined ||
    !bytesEqual(imprint, message.hash)
  ) {
    return yield* new CmsError({
      code: CmsErrorCodeValue.timestampError,
      reason: "The timestamp token does not match the reserved PDF byte range.",
      operation: CmsOperationValue.timestamp,
    });
  }
});
