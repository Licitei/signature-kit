import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Effect, Layer, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { readFile } from "node:fs/promises";
import { signingCorpus, signingOptions } from "../../../tooling/testing/pdf-signing-benchmark.js";
import { ByteCopies, byteCopiesLayer, dedicatedBytes, detachedContent } from "../src/bytes.js";
import { VerifyDetachedSignedDataInputSchema } from "../src/cms/config.js";
import { verifyDetachedSignedData } from "../src/cms/verify.js";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  webCryptoLayer,
  pdfEngineLayer,
} from "../src/engine.js";
import { signedBytes } from "../src/pdf-contents.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { computePlacement, noteHelperHandoff } from "../src/signature-compute.js";
import { PdfCore } from "../src/wasm/pdf-core.js";
import { loadRevision } from "../src/revision-hash.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const counts = Effect.gen(function* () {
  return yield* (yield* ByteCopies).read;
});

const wasm = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));
const signing = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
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
    yield* noteHelperHandoff(part.byteLength);
    yield* Effect.exit(verifyDetachedSignedData({ cms: content, content }));
    expect(Object.fromEntries(yield* counts)).toEqual({
      documentJoin: 0,
      documentCopy: 0,
      helperHandoff: 1,
      byteRange: 0,
      cmsContent: 0,
    });
  }).pipe(Effect.provide([byteCopiesLayer, webCryptoLayer, codecsTestLayer])),
);

const signAndCount = (transfer: boolean) =>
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
    const expected = Array.from(source);
    const session = yield* a1.open({ pfx, password: Redacted.make("changeit") });
    const revision = yield* documents.open(source, { transfer });
    const opened = yield* counts;
    const read = yield* documents.read(revision);
    expect(Array.from(read)).toEqual(expected);
    expect(read.buffer).not.toBe(source.buffer);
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
    return { opened: Object.fromEntries(opened), signed: Object.fromEntries(yield* counts) };
  }).pipe(Effect.provide(byteCopiesLayer), Effect.provide(signing));

it.effect("copies a signed document once per contiguous consumer and never twice for CMS", () =>
  Effect.gen(function* () {
    const { opened, signed } = yield* signAndCount(false);
    expect(opened.documentCopy).toBe(1);
    expect(signed).toEqual({
      documentJoin: 1,
      documentCopy: 2,
      helperHandoff: 0,
      byteRange: 0,
      cmsContent: 1,
    });
  }),
);

it.effect("takes ownership of a transferred document without copying it", () =>
  Effect.gen(function* () {
    const { opened, signed } = yield* signAndCount(true);
    expect(opened.documentCopy).toBe(0);
    expect(signed).toEqual({
      documentJoin: 1,
      documentCopy: 1,
      helperHandoff: 0,
      byteRange: 0,
      cmsContent: 1,
    });
  }),
);

it.effect("copies a transferred view that does not own its whole buffer", () =>
  Effect.gen(function* () {
    const documents = yield* Documents;
    const backing = Uint8Array.of(0, 1, 2, 3);
    const view = backing.subarray(1);
    const revision = yield* documents.open(view, { transfer: true });
    const owned = Uint8Array.of(4, 5, 6);
    yield* documents.open(owned, { transfer: true });
    expect(Object.fromEntries(yield* counts).documentCopy).toBe(1);
    view.fill(9);
    expect(Array.from(yield* documents.export(revision.handle))).toEqual([1, 2, 3]);
  }).pipe(Effect.provide(byteCopiesLayer), Effect.provide(signing)),
);

it.effect("prepares a checkpointed revision without joining or re-reading its bytes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
    const documents = yield* Documents;
    const a1 = yield* A1Sessions;
    const signatures = yield* PdfSignatures;
    const verification = yield* PdfVerification;
    const core = yield* PdfCore;
    const input = signingCorpus(core).find(({ name }) => name === "synthetic-21mib");
    if (input === undefined) return yield* Effect.die("Missing the 21 MiB corpus entry.");
    const source = new Uint8Array(yield* input.pdf);
    const pfx = Redacted.make(
      new Uint8Array(
        yield* Effect.promise(() =>
          readFile(new URL("../../../tooling/testing/fixtures/local/ecpf.p12", import.meta.url)),
        ),
      ),
    );
    const session = yield* a1.open({ pfx, password: Redacted.make("changeit") });
    const cold = yield* documents.open(source);
    const coldSource = yield* documents[loadRevision](cold.handle);
    expect(yield* coldSource.hash.ready("sha256")).toBeUndefined();
    const beforeCold = yield* counts;
    const coldPreparation = yield* signatures.prepare(cold, signingOptions(session));
    expect((yield* counts).get("documentJoin")).toBe(beforeCold.get("documentJoin"));
    yield* signatures.release(coldPreparation.preparationId);
    const revision = yield* documents.open(source);
    const stored = yield* documents[loadRevision](revision.handle);
    expect(yield* stored.hash.state("sha256")).toBeDefined();
    const before = yield* counts;
    const preparation = yield* signatures.prepare(revision, signingOptions(session));
    const prepared = yield* counts;
    expect(prepared.get("documentJoin")).toBe(before.get("documentJoin"));
    expect(prepared.get("byteRange") ?? 0).toBe(0);
    const receipt = yield* signatures.confirm(preparation.preparationId);
    const report = yield* verification.verify(receipt.signedRevision);
    expect(report.signatures[0]?.integrity).toBe("valid");
    const after = yield* counts;
    expect(after.get("byteRange") ?? 0).toBe(0);
    expect(after.get("cmsContent") ?? 0).toBe(1);
    expect(after.get("helperHandoff") ?? 0).toBe(0);
  }).pipe(Effect.provide(byteCopiesLayer), Effect.provide(signing)),
);
