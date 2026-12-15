import { pdfCoreBackendLayer } from "@signature-kit/engine/wasm/pdf-signing-core";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { describe, expect, it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Effect, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { readFile } from "node:fs/promises";
import { compose, Document, Page, Span, Text } from "@signature-kit/engine/compose";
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
import { composeFileLayer } from "@signature-kit/engine/wasm/compose";
import { PdfCore } from "../src/wasm/pdf-core.js";
import type { A1SessionInfo, PdfPrepareOptions } from "../src/rpc.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const wasm = pdfCoreBackendLayer.pipe(
  Layer.provideMerge(
    Layer.merge(pdfCoreFileLayer, composeFileLayer).pipe(
      Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
    ),
  ),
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
  it("flips to the opposite side instead of covering the anchor text", () => {
    const box: readonly [number, number, number, number] = [0, 0, 300, 200];
    const page = { pageIndex: 0, rotate: 0, cropBox: box, mediaBox: box };
    const place = (
      anchor: readonly [number, number, number, number],
      position: "left" | "right" | "above" | "below" | "over",
      width: number,
      height: number,
    ) =>
      positionTextStamp(page, anchor, {
        kind: "text",
        name: "Approval",
        text: "anchor",
        position,
        size: { width, height },
      });
    const left: readonly [number, number, number, number] = [20, 40, 100, 55];
    const right: readonly [number, number, number, number] = [200, 40, 280, 55];
    expect(place(left, "right", 180, 82)).toEqual([100, 78, 280, 160]);
    expect(place(left, "left", 180, 82)).toEqual([100, 78, 280, 160]);
    expect(place(right, "right", 150, 40)).toEqual([50, 120, 200, 160]);
    expect(place(left, "left", 240, 82)).toBeUndefined();
    expect(place(left, "right", 240, 82)).toBeUndefined();
    expect(place([20, 5, 100, 20], "above", 120, 30)).toEqual([20, 150, 140, 180]);
    expect(place([20, 180, 100, 195], "below", 120, 30)).toEqual([20, 20, 140, 50]);
    expect(place([20, 80, 100, 120], "below", 120, 150)).toBeUndefined();
    expect(place(left, "over", 300, 200)).toEqual(box);
    expect(place(left, "over", 240, 201)).toBeUndefined();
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
    "rejects created fields outside the page crop box and keeps invisible fields",
    () =>
      Effect.gen(function* () {
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const session = yield* openSession;
        const source = yield* documents.open(
          yield* compose(Document(Page([Text("Anchor")], { size: [300, 300] }))),
        );
        const create = (rect: readonly [number, number, number, number]) =>
          pdf.prepare(source, {
            session,
            field: { kind: "create", name: "Outside", page: 0, rect },
            appearance: { kind: "visible" },
            policy: "cades",
          });
        for (const rect of [
          [400, 400, 520, 440],
          [-200, 20, -80, 60],
          [250, 20, 370, 60],
        ] satisfies ReadonlyArray<readonly [number, number, number, number]>) {
          expect((yield* Effect.flip(create(rect))).code).toBe("placementRectOutsidePage");
        }
        const inside = yield* create([20, 20, 140, 60]);
        expect(inside.widget).toMatchObject({ kind: "visible", rect: [20, 20, 140, 60] });
        yield* pdf.release(inside.preparationId);
        const invisible = yield* pdf.prepare(source, {
          session,
          field: { kind: "create", name: "Hidden", page: 0, rect: [0, 0, 0, 0] },
          appearance: { kind: "none" },
          policy: "cades",
        });
        expect(invisible.widget.kind).toBe("invisible");
        yield* pdf.release(invisible.preparationId);
      }).pipe(Effect.provide(layer)),
    15_000,
  );

  it.effect(
    "prints the visible signing date in Brasília time",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2027-01-01T00:41:00Z"));
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const session = yield* openSession;
        const source = yield* documents.open(
          yield* compose(Document(Page([Text("Anchor")], { size: [400, 300] }))),
        );
        const preparation = yield* pdf.prepare(source, {
          session,
          field: { kind: "create", name: "Visible", page: 0, rect: [20, 20, 380, 90] },
          appearance: { kind: "visible" },
          policy: "cades",
        });
        const preview = yield* documents.export(preparation.previewRevision.handle);
        const text = new TextDecoder("latin1").decode(preview.subarray(source.byteLength));
        expect(text).toContain("31/12/2026, 21:41");
        expect(text).toContain("UTC-03:00");
        expect(text).not.toContain("2027-01-01");
        yield* pdf.release(preparation.preparationId);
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
