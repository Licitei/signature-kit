import { Effect } from "effect";
import type { Redacted } from "effect";
import type { CodecsService } from "../wasm/codecs.js";
import * as Traced from "../tracing.js";

export const parsePkcs12 = Effect.fn(function* (
  data: Uint8Array,
  password: Redacted.Redacted<string>,
  codecs: CodecsService,
) {
  yield* Effect.annotateCurrentSpan("signature_kit.pkcs12.bytes", data.byteLength);
  const opened = yield* codecs.pkcs12(data, password);
  yield* Effect.annotateCurrentSpan("signature_kit.certificate_count", opened.chain.length + 1);
  return opened;
}, Traced.withSpan("crypto.pkcs12.parse"));
