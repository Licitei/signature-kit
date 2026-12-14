import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { describe, expect, it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { readFile } from "node:fs/promises";
import { compose, Document, Page, Span, Text } from "../dist/compose.js";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  webCryptoLayer,
  pdfEngineLayer,
} from "../src/engine.js";
import { positionTextStamp } from "../src/signature-placement.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import { PdfVerification, pdfVerificationLayer } from "../src/pdf-verification.js";
import { composeFileLayer } from "../dist/wasm/compose.js";
import { PdfCore } from "../src/wasm/pdf-core.js";
import type { A1SessionInfo, PdfPrepareOptions } from "../src/rpc.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const wasm = Layer.merge(pdfCoreFileLayer, composeFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const layer = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(wasm),
);
const password = Redacted.make("changeit");
const fixture = (name: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(new URL(`../../../crates/pdf/tests/fixtures/pdf/${name}`, import.meta.url)),
      ),
  );
const certificate = Effect.promise(async () =>
  Redacted.make(
    new Uint8Array(
      await readFile(new URL("../../../tooling/testing/fixtures/local/ecpf.p12", import.meta.url)),
    ),
  ),
);
const openSession = Effect.gen(function* () {
  const a1 = yield* A1Sessions;
  return yield* a1.open({ pfx: yield* certificate, password });
});
const closeRect = (actual: readonly number[], expected: readonly number[]) => {
  expect(actual).toHaveLength(expected.length);
  for (const [index, value] of expected.entries()) {
    expect(Math.abs((actual[index] ?? 0) - value)).toBeLessThanOrEqual(0.5);
  }
};
const textField = (session: A1SessionInfo, text: string, fallback = false): PdfPrepareOptions => ({
  session,
  field: {
    kind: "text",
    name: "Approval",
    text,
    caseInsensitive: true,
    accentInsensitive: true,
    occurrence: { kind: "first" },
    position: "below",
    offset: [0, 6],
    size: { width: 120, height: 36 },
    ...(fallback
      ? {
          fallback: {
            kind: "lastPageCorner",
            corner: "bottomRight",
            margin: 20,
            size: { width: 100, height: 40 },
          },
        }
      : {}),
  },
  appearance: { kind: "visible" },
  policy: "cades",
});

describe("signature text placement", () => {
  it("shifts partially off-page stamps, accepts exact fits and rejects excessive heights", () => {
    const box: readonly [number, number, number, number] = [0, 0, 300, 200];
    const page = { pageIndex: 0, rotate: 0, cropBox: box, mediaBox: box };
    const anchor: readonly [number, number, number, number] = [20, 40, 100, 55];
    const place = (position: "left" | "right" | "over", width: number, height: number) =>
      positionTextStamp(page, anchor, {
        kind: "text",
        name: "Approval",
        text: "anchor",
        position,
        size: { width, height },
      });
    expect(place("left", 240, 82)).toEqual([0, 78, 240, 160]);
    expect(place("right", 240, 82)).toEqual([60, 78, 300, 160]);
    expect(place("over", 300, 200)).toEqual(box);
    expect(place("over", 240, 201)).toBeUndefined();
  });

  it.effect(
    "flips vertical placements near either edge and shifts horizontally without shrinking",
    () =>
      Effect.gen(function* () {
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const session = yield* openSession;
        const options = textField(session, "Anchor");
        if (options.field.kind !== "text") return yield* Effect.die("expected text placement");
        for (const top of [12, 40, 265]) {
          const page = Page([Text("Anchor")], { size: [300, 300], margins: [top, 0, 0, 120] });
          const source = yield* documents.open(yield* compose(Document(page)));
          const preparation = yield* pdf.prepare(source, {
            ...options,
            field: {
              ...options.field,
              position: top < 100 ? "above" : "below",
              size: { width: 240, height: 82 },
            },
          });
          if (preparation.widget.kind !== "visible")
            return yield* Effect.die("expected visible widget");
          const [left, bottom, right, upper] = preparation.widget.rect;
          expect(left).toBeCloseTo(60);
          expect(right).toBeCloseTo(300);
          expect(upper - bottom).toBeCloseTo(82);
          if (top < 100) expect(upper).toBeLessThan(300 - top);
          else expect(bottom).toBeGreaterThan(300 - top);
          yield* pdf.release(preparation.preparationId);
        }
      }).pipe(Effect.provide(layer)),
    15_000,
  );

  it.effect(
    "rejects oversized stamps or uses the configured last page fallback",
    () =>
      Effect.gen(function* () {
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const session = yield* openSession;
        const source = yield* documents.open(
          yield* compose(
            Document(
              Page([Text("Anchor")], { size: [300, 300] }),
              Page([Text("Last")], { size: [400, 400] }),
            ),
          ),
        );
        const options = textField(session, "Anchor", true);
        if (options.field.kind !== "text") return yield* Effect.die("expected text placement");
        const field = { ...options.field, size: { width: 301, height: 82 } };
        expect(
          (yield* Effect.flip(
            pdf.prepare(source, { ...options, field: { ...field, fallback: undefined } }),
          )).code,
        ).toBe("placementRectOutsidePage");
        const prepared = yield* pdf.prepare(source, { ...options, field });
        expect(prepared.widget).toMatchObject({ page: 1, rect: [280, 20, 380, 60] });
        yield* pdf.release(prepared.preparationId);
      }).pipe(Effect.provide(layer)),
    15_000,
  );

  it.effect(
    "signs through a text anchor and validates the signed field",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00Z"));
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const verification = yield* PdfVerification;
        const session = yield* openSession;
        const source = yield* documents.open(yield* fixture("helvetica-winansi.pdf"));
        const preparation = yield* pdf.prepare(
          source,
          textField(session, "[[licitei-assinatura]]"),
        );
        expect(preparation.widget.kind).toBe("visible");
        if (preparation.widget.kind !== "visible")
          return yield* Effect.die("expected a visible widget");
        expect(preparation.widget.page).toBe(0);
        closeRect(preparation.widget.rect, [110.9413, 605.312, 230.9413, 641.312]);
        const receipt = yield* pdf.confirm(preparation.preparationId);
        const report = yield* verification.verify(receipt.signedRevision);
        expect(report.signatures[0]).toMatchObject({ fieldName: "Approval", integrity: "valid" });
        const [field] = (yield* pdf.fields(receipt.signedRevision)).fields;
        if (field?.widgets[0]?.rect === undefined) {
          return yield* Effect.die("expected a signed widget rectangle");
        }
        closeRect(field.widgets[0].rect, preparation.widget.rect);
      }).pipe(Effect.provide(layer)),
    30_000,
  );

  it.effect(
    "resolves a compose-generated rotated cropped page across split runs and lines",
    () =>
      Effect.gen(function* () {
        const core = yield* PdfCore;
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const session = yield* openSession;
        const composed = yield* compose(
          Document(
            Page([Text("primeira página sem âncora")]),
            Page([Text([Span("Assin", { fontWeight: 700 }), Span("atura")]), Text("do cliente")]),
          ),
        );
        const rotated = yield* core.edit(composed, [
          {
            op: "set",
            target: { base: { kind: "page", pageIndex: 1 } },
            key: "Rotate",
            value: "90",
          },
          {
            op: "set",
            target: { base: { kind: "page", pageIndex: 1 } },
            key: "CropBox",
            value: "[40 50 555 792]",
          },
        ]);
        const source = yield* documents.open(rotated);
        const options = textField(session, "assinatura do cliente");
        if (options.field.kind !== "text") return yield* Effect.die("expected text placement");
        const preparation = yield* pdf.prepare(source, {
          ...options,
          field: { ...options.field, pageIndexes: [1], position: "left", offset: [6, 0] },
        });
        expect(preparation.widget.kind).toBe("visible");
        if (preparation.widget.kind !== "visible") {
          return yield* Effect.die("expected a visible widget");
        }
        expect(preparation.widget.page).toBe(1);
        closeRect(preparation.widget.rect, [52, 637.3248, 88, 757.3248]);
        yield* pdf.release(preparation.preparationId);
      }).pipe(Effect.provide(layer)),
    15_000,
  );

  it.effect(
    "uses the opt-in last-page corner with rotated cropped page geometry",
    () =>
      Effect.gen(function* () {
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const session = yield* openSession;
        const source = yield* documents.open(yield* fixture("rotated-cropped.pdf"));
        const preparation = yield* pdf.prepare(source, textField(session, "missing anchor", true));
        expect(preparation.widget.kind).toBe("visible");
        if (preparation.widget.kind !== "visible")
          return yield* Effect.die("expected a visible widget");
        expect(preparation.widget.page).toBe(1);
        closeRect(preparation.widget.rect, [92, 92, 132, 192]);
        yield* pdf.release(preparation.preparationId);
      }).pipe(Effect.provide(layer)),
    15_000,
  );

  it.effect(
    "returns typed misses and ambiguous matches",
    () =>
      Effect.gen(function* () {
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const session = yield* openSession;
        const source = yield* documents.open(yield* fixture("helvetica-winansi.pdf"));
        expect(
          (yield* Effect.flip(pdf.prepare(source, textField(session, "missing anchor")))).code,
        ).toBe("placementNoMatch");
        const ambiguous = textField(session, "a");
        if (ambiguous.field.kind !== "text") return yield* Effect.die("expected text placement");
        const field = ambiguous.field;
        const all: PdfPrepareOptions = {
          ...ambiguous,
          field: { ...field, occurrence: { kind: "all" } },
        };
        expect((yield* Effect.flip(pdf.prepare(source, all))).code).toBe("placementAmbiguous");
        const outside: PdfPrepareOptions = {
          ...ambiguous,
          field: { ...field, text: "[[licitei-assinatura]]", offset: [0, 10000] },
        };
        expect((yield* Effect.flip(pdf.prepare(source, outside))).code).toBe(
          "placementRectOutsidePage",
        );
      }).pipe(Effect.provide(layer)),
    15_000,
  );
});
