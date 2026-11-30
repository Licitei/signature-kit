import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Effect, Layer, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { readFile } from "node:fs/promises";
import { ByteCopies, byteCopiesLayer, dedicatedBytes, detachedContent } from "../src/bytes.js";
import { VerifyDetachedSignedDataInputSchema } from "../src/cms/config.js";
import { verifyDetachedSignedData } from "../src/cms/verify.js";
import { A1Sessions, Documents, localRuntimeLayer, pdfEngineLayer } from "../src/engine.js";
import { signedBytes } from "../src/pdf-contents.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { computePlacement, helperSource } from "../src/signature-compute.js";

const counts = Effect.gen(function* () {
  return yield* (yield* ByteCopies).read;
});

const wasm = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));
const signing = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(localRuntimeLayer()),
  Layer.provideMerge(wasm),
);

it.effect("keeps an owned byte range in one ArrayBuffer through verification", () =>
  Effect.gen(function* () {
    const pdf = new Uint8Array(64);
    const content = signedBytes(pdf, [0, 20, 40, 10]);
    const decoded = yield* Schema.decodeUnknownEffect(VerifyDetachedSignedDataInputSchema)({
      cms: content,
      content,
    });
    expect(decoded.content.buffer).toBe(content.buffer);
    expect(decoded.cms.buffer).toBe(content.buffer);
    expect(detachedContent(decoded.content).copied).toBe(false);
    expect(detachedContent(decoded.content).buffer).toBe(content.buffer);
    const view = content.subarray(1, 4);
    expect(detachedContent(view).copied).toBe(true);
    expect(dedicatedBytes(content)).toEqual({ bytes: content, copied: false });
    expect(dedicatedBytes(view).copied).toBe(true);
    expect(computePlacement(64)).toBe("helper");
    expect(computePlacement(2 * 1024 * 1024)).toBe("local");
    const part = new Uint8Array([1, 2, 3, 4]);
    const handed = yield* helperSource([part], part.byteLength);
    expect(handed).not.toBe(part);
    expect(Array.from(handed)).toEqual(Array.from(part));
    yield* Effect.exit(verifyDetachedSignedData({ cms: content, content }));
    expect(Object.fromEntries(yield* counts)).toEqual({
      documentJoin: 0,
      documentCopy: 0,
      helperHandoff: 1,
      byteRange: 0,
      cmsContent: 0,
    });
  }).pipe(Effect.provide(byteCopiesLayer)),
);

it.effect("copies a signed document once per contiguous consumer and never twice for CMS", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
    const documents = yield* Documents;
    const a1 = yield* A1Sessions;
    const signatures = yield* PdfSignatures;
    const verification = yield* PdfVerification;
    const pfx = Redacted.make(
      new Uint8Array(
        yield* Effect.promise(() =>
          readFile(new URL("../../../tooling/testing/fixtures/local/ecpf.p12", import.meta.url)),
        ),
      ),
    );
    const source = new Uint8Array(
      yield* Effect.promise(() =>
        readFile(
          new URL("../../../crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf", import.meta.url),
        ),
      ),
    );
    const session = yield* a1.open({ pfx, password: Redacted.make("changeit") });
    const revision = yield* documents.open(source);
    expect((yield* documents.read(revision)).buffer).toBe(source.buffer);
    const preparation = yield* signatures.prepare(revision, {
      session,
      field: { kind: "create", name: "Approval", page: 0, rect: [32, 28, 192, 76] },
      appearance: { kind: "visible" },
      policy: "icpBrasilAdRbV11",
    });
    const receipt = yield* signatures.confirm(preparation.preparationId);
    yield* documents.export(receipt.signedRevision.handle);
    const report = yield* verification.verify(receipt.signedRevision);
    expect(report.signatures[0]?.integrity).toBe("valid");
    expect(Object.fromEntries(yield* counts)).toEqual({
      documentJoin: 2,
      documentCopy: 0,
      helperHandoff: 0,
      byteRange: 1,
      cmsContent: 0,
    });
  }).pipe(Effect.provide(byteCopiesLayer), Effect.provide(signing)),
);
