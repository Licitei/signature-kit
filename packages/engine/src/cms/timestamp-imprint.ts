import { Clock, Effect } from "effect";
import { bytesEqual } from "../bytes.js";
import type { CodecsService } from "../wasm/codecs.js";
import { CmsError, CmsErrorCodeValue, CmsOperationValue } from "./config.js";

export const checkTimestampSha256Imprint = Effect.fn(function* (
  der: Uint8Array,
  imprint: Uint8Array,
  codecs: CodecsService,
) {
  const report = yield* codecs.signedData(
    { cms: der, at: new Date(yield* Clock.currentTimeMillis), timestamp: true },
    CmsOperationValue.timestamp,
  );
  const info = report.timestamp;
  if (info?.hash !== "sha256" || !bytesEqual(imprint, info.hashedMessage)) {
    return yield* new CmsError({
      code: CmsErrorCodeValue.timestampError,
      reason: "The timestamp token does not match the reserved PDF byte range.",
      operation: CmsOperationValue.timestamp,
    });
  }
});
