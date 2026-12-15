import { pdfCoreBackendLayer } from "@signature-kit/engine/wasm/pdf-signing-core";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Effect, Layer, Option } from "effect";
import { Digest } from "effect/crypto";
import { composeFileLayer } from "@signature-kit/engine/wasm/compose";
import { Documents, localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../src/pdf-signatures.js";
import {
  mergePlacementContext,
  rubricPlacements,
  stampSize,
  suggestPlacement,
} from "../src/placement.js";
import { codecsTestLayer } from "./fixtures/codecs.js";

const wasm = pdfCoreBackendLayer.pipe(
  Layer.provideMerge(
    Layer.merge(pdfCoreFileLayer, composeFileLayer).pipe(
      Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
    ),
  ),
);
const layer = pdfSignaturesLayer.pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(wasm),
);

const pdfOf = (pages: ReadonlyArray<string>) => {
  const encoder = new TextEncoder();
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    ...pages.flatMap((content, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${3 + pages.length * 2} 0 R >> >> /Contents ${4 + index * 2} 0 R >>`,
      `<< /Length ${encoder.encode(content).length} >>\nstream\n${content}\nendstream`,
    ]),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const parts = ["%PDF-1.7\n"];
  const offsets = objects.map((object, index) => {
    const offset = encoder.encode(parts.join("")).length;
    parts.push(`${index + 1} 0 obj\n${object}\nendobj\n`);
    return offset;
  });
  const xref = encoder.encode(parts.join("")).length;
  parts.push(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`,
    ...offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`),
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
  return encoder.encode(parts.join(""));
};

const plain = "BT /F1 12 Tf 72 700 Td (Contrato de prestacao de servicos) Tj ET";
const dense = Array.from(
  { length: 250_200 },
  (_, index) =>
    `BT /F1 ${index % 2 === 0 ? 4 : 7} Tf ${index % 600} ${Math.floor(index / 600)} Td (x) Tj ET`,
).join("\n");

describe("placement context extraction", () => {
  it.effect(
    "degrades to geometry when text limits are exceeded",
    () =>
      Effect.gen(function* () {
        const documents = yield* Documents;
        const signatures = yield* PdfSignatures;
        const source = yield* documents.open(pdfOf([plain, dense]));
        const limited = yield* signatures.placementContext(source);
        expect(limited.pages).toHaveLength(2);
        expect(limited.textLimited).toBe(true);
        expect(limited.textPages).toEqual([]);
        expect(limited.text).toEqual([]);
        expect(Option.isNone(suggestPlacement(limited, { size: stampSize() }))).toBe(true);
        expect(rubricPlacements(limited, { signaturePages: [1] }).notices).toEqual([
          { _tag: "textUnknown", page: 0 },
        ]);
        const first = yield* signatures.placementContext(source, [0]);
        expect(first.textLimited).toBe(false);
        expect(first.textPages).toEqual([0]);
        expect(first.text.every(({ page }) => page === 0)).toBe(true);
        const merged = mergePlacementContext(limited, first);
        expect(merged.textPages).toEqual([0]);
        expect(merged.textLimited).toBe(true);
        expect(
          rubricPlacements(merged, { signaturePages: [1] }).placements.map(({ page }) => page),
        ).toEqual([0]);
      }).pipe(Effect.provide(layer)),
    60_000,
  );
});
