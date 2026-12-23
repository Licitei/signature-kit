import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { expect, layer } from "@effect/vitest";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { Effect, Layer } from "effect";
import { compose, Document, Page, Text } from "../../dist/compose.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import type { PdfCoreFindTextOptions } from "../../src/wasm/config.js";

const testLayer = Layer.merge(pdfCoreFileLayer, composeFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);

const search = (options: PdfCoreFindTextOptions) =>
  Effect.scoped(
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = yield* compose(
        Document(
          Page([Text("Contrato de prestação"), Text("Assinatura do contratante")]),
          Page([Text("sem âncora nesta página")]),
          Page([Text("Assinatura da testemunha"), Text("ASSINATURA do fiador")]),
          Page([Text("anexo final")]),
        ),
      );
      const session = yield* core.openSigningDocument([pdf]);
      return yield* session.findText(options);
    }),
  );

const located = (options: PdfCoreFindTextOptions) =>
  search(options).pipe(
    Effect.map((found) => ({
      pageCount: found.pageCount,
      matches: found.matches.map((match) => ({
        pageIndex: match.pageIndex,
        top: Math.round(Math.max(...match.quads.map((quad) => quad[3]))),
      })),
      pages: found.pages.map((page) => page.pageIndex),
    })),
  );

layer(testLayer)("findText", (it) => {
  it.effect(
    "selects the first, last and indexed occurrence across pages",
    () =>
      Effect.gen(function* () {
        const query = {
          query: "assinatura",
          caseInsensitive: true,
        } satisfies PdfCoreFindTextOptions;
        const all = yield* located({ ...query, occurrence: { kind: "all" } });
        expect(all.pageCount).toBe(4);
        expect(all.matches.map((match) => match.pageIndex)).toEqual([0, 2, 2]);
        const [firstAll, secondAll, thirdAll] = all.matches;
        expect(secondAll?.top).toBeGreaterThan(thirdAll?.top ?? Number.POSITIVE_INFINITY);

        const first = yield* located({ ...query, occurrence: { kind: "first" } });
        expect(first.matches).toEqual([firstAll]);
        expect(first.pages).toEqual([0, 3]);

        const last = yield* located({ ...query, occurrence: { kind: "last" } });
        expect(last.matches).toEqual([thirdAll]);
        expect(last.pages).toEqual([2, 3]);

        const second = yield* located({ ...query, occurrence: { kind: "index", index: 2 } });
        expect(second.matches).toEqual([secondAll]);

        const third = yield* located({ ...query, occurrence: { kind: "index", index: 3 } });
        expect(third.matches).toEqual([thirdAll]);
      }),
    15_000,
  );

  it.effect(
    "returns no match for an absent query, an index past the end or a case mismatch",
    () =>
      Effect.gen(function* () {
        const absent = yield* located({ query: "procuração", occurrence: { kind: "last" } });
        expect(absent.matches).toEqual([]);
        expect(absent.pages).toEqual([3]);

        const past = yield* located({
          query: "assinatura",
          caseInsensitive: true,
          occurrence: { kind: "index", index: 4 },
        });
        expect(past.matches).toEqual([]);

        const exact = yield* located({ query: "ASSINATURA", occurrence: { kind: "all" } });
        expect(exact.matches.map((match) => match.pageIndex)).toEqual([2]);
      }),
    15_000,
  );

  it.effect(
    "reports every candidate of an ambiguous query and honours the requested pages",
    () =>
      Effect.gen(function* () {
        const ambiguous = yield* located({
          query: "assinatura d",
          caseInsensitive: true,
          occurrence: { kind: "all" },
        });
        expect(ambiguous.matches).toHaveLength(3);

        const scoped = yield* located({
          query: "assinatura",
          caseInsensitive: true,
          occurrence: { kind: "last" },
          pageIndexes: [0, 1],
        });
        expect(scoped.matches.map((match) => match.pageIndex)).toEqual([0]);

        const accent = yield* located({
          query: "prestacao",
          accentInsensitive: true,
          occurrence: { kind: "first" },
        });
        expect(accent.matches.map((match) => match.pageIndex)).toEqual([0]);
      }),
    15_000,
  );

  it.effect("rejects an occurrence index that does not fit 32 bits", () =>
    Effect.gen(function* () {
      const at = (index: number) =>
        search({ query: "Assinatura", occurrence: { kind: "index", index } });
      expect((yield* at(0xffff_ffff)).matches).toEqual([]);
      const error = yield* Effect.flip(at(0x1_0000_0001));
      expect(error).toMatchObject({
        code: "pdfCore.INVALID_OPTIONS",
        schemaName: "PdfCoreFindTextOptions",
      });
    }),
  );
});
