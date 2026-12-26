import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Redacted, Result } from "effect";

import { pageSize, placementContextFrom } from "../../dist/placement.js";

import {
  PdfCoreError,
  PdfCoreErrorCodeValue,
  PdfCoreOperationValue,
} from "../../dist/wasm/config.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore, makeLazyPdfCore, makePdfCore } from "../../dist/wasm/pdf-core.js";
import {
  CORPUS_FIXTURE_NAMES,
  LINK_FIXTURE_URIS,
  PDF_CORE_FIXTURES_DIR,
  type CorpusFixtureName,
} from "./corpus.ts";

const MAX_SIGNING_WASM_BYTES = 990_000;
const MAX_TOOLS_WASM_BYTES = 1_920_000;
const MAX_COMPOSE_WASM_BYTES = 330_000;
const MAX_COMPOSE_ART_WASM_BYTES = 941_000;
const MAX_CODECS_WASM_BYTES = 232_000;
const codecsWasmUrl = new URL("../../dist/wasm/codecs.wasm", import.meta.url);
const composeWasmUrl = new URL("../../dist/wasm/compose.wasm", import.meta.url);
const composeArtWasmUrl = new URL("../../dist/wasm/compose-art.wasm", import.meta.url);
const signingWasmUrl = new URL("../../dist/wasm/signature-kit-signing.wasm", import.meta.url);
const wasmUrl = new URL("../../dist/wasm/signature-kit.wasm", import.meta.url);
const testLayer = pdfCoreFileLayer.pipe(Layer.provideMerge(NodeServices.layer));

const readFixture = (name: CorpusFixtureName): Uint8Array =>
  new Uint8Array(readFileSync(join(PDF_CORE_FIXTURES_DIR, name)));

const LITEPARSE_DIMS: Readonly<Record<CorpusFixtureName, readonly [number, number]>> = {
  "links.pdf": [612, 792],
  "helvetica-winansi.pdf": [612, 792],
  "react-pdf-declaration.pdf": [595.28, 841.89],
  "takumi-declaration.pdf": [595.276, 841.89],
  "rotated-cropped.pdf": [612, 792],
  "object-streams.pdf": [612, 792],
  "incremental-update.pdf": [612, 792],
  "broken-xref.pdf": [612, 792],
  "icp-signed.pdf": [300, 200],
  "habilitacao-150.pdf": [612, 792],
};

const encryptedFixture = (): Uint8Array => {
  const body = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n",
  ].join("");
  const encoder = new TextEncoder();
  const head = `%PDF-1.7\n${body}`;
  const xref = encoder.encode(head).byteLength;
  return encoder.encode(
    `${head}trailer\n<< /Size 4 /Root 1 0 R /Encrypt << /Filter /Standard >> >>\nstartxref\n${xref}\n%%EOF\n`,
  );
};

const manyItemsFixture = (pageCount: number, itemsPerPage: number): Uint8Array => {
  const lines = [
    "BT /F1 10 Tf",
    ...Array.from(
      { length: itemsPerPage },
      (_, index) => `1 0 0 1 ${Math.floor(index / 700) * 30} ${(index % 700) + 20} Tm (a) Tj`,
    ),
    "ET",
  ];
  const content = lines.join("\n");
  const kids = Array.from({ length: pageCount }, (_, index) => `${index + 5} 0 R`).join(" ");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ...Array.from(
      { length: pageCount },
      () =>
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 3 0 R >> >> >>",
    ),
  ];
  const pdfHeader = "%PDF-1.7\n";
  const pdfBodies = objects.map((body, index) => `${index + 1} 0 obj\n${body}\nendobj\n`);
  const pdfStarts = pdfBodies.reduce<number[]>(
    (list, chunk) => {
      list.push((list.at(-1) ?? 0) + chunk.length);
      return list;
    },
    [pdfHeader.length],
  );
  const offsets = pdfStarts.slice(0, pdfBodies.length);
  const xref = pdfStarts[pdfBodies.length] ?? pdfHeader.length;
  const pdf =
    `${pdfHeader}${pdfBodies.join("")}` +
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
};

const styledFixture = (): Uint8Array => {
  const pages = [
    [
      "BT /F2 9 Tf 1 0 0 1 28 700 Tm (17/06/2026 15:39:26) Tj ET",
      "BT /F2 9 Tf 1 0 0 1 111.9 700 Tm (    ) Tj ET",
      "BT /F2 9 Tf 1 0 0 1 122 700 Tm (MENSAGEM) Tj ET",
      "BT /F1 9 Tf 1 0 0 1 28 680 Tm (Marca: ) Tj /F2 9 Tf (ACME) Tj ET",
      "BT /F3 9 Tf 1 0 0 1 28 660 Tm (Nota) Tj ET",
    ].join("\n"),
    "",
    [
      "BT /F2 12 Tf 1 0 0 1 272 700 Tm (LOTE ) Tj ET",
      "BT /F2 12 Tf 1 0 0 1 307.6 700 Tm (50) Tj ET",
      "BT /F1 9 Tf 1 0 0 1 28 680 Tm (AB) Tj ET",
      "BT /F1 9 Tf 1 0 0 1 40.006 680 Tm (CD) Tj ET",
    ].join("\n"),
  ];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [6 0 R 8 0 R 10 0 R] /Count 3 >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>",
    ...pages.flatMap((content, index) => [
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${index * 2 + 7} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    ]),
  ];
  const pdfHeader = "%PDF-1.7\n";
  const pdfBodies = objects.map((body, index) => `${index + 1} 0 obj\n${body}\nendobj\n`);
  const pdfStarts = pdfBodies.reduce<number[]>(
    (list, chunk) => {
      list.push((list.at(-1) ?? 0) + chunk.length);
      return list;
    },
    [pdfHeader.length],
  );
  const offsets = pdfStarts.slice(0, pdfBodies.length);
  const xref = pdfStarts[pdfBodies.length] ?? pdfHeader.length;
  const pdf =
    `${pdfHeader}${pdfBodies.join("")}` +
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
};

const textItems = (page: { text: string; offsets: Uint32Array; styles: Uint8Array }) =>
  Array.from({ length: page.offsets.length - 1 }, (_, index) => ({
    text: page.text.slice(page.offsets[index], page.offsets[index + 1]),
    style: page.styles[index],
  }));

layer(testLayer)("PdfCore", (it) => {
  it.effect("inspects page geometry, links and text of the corpus", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const inspection = yield* core.inspect(readFixture("links.pdf"), { text: true, links: true });
      expect(inspection.pages).toHaveLength(1);
      const [width, height] = LITEPARSE_DIMS["links.pdf"];
      const media = inspection.pages[0]?.mediaBox;
      expect((media?.[2] ?? Number.NaN) - (media?.[0] ?? Number.NaN)).toBeCloseTo(width, 0);
      expect((media?.[3] ?? Number.NaN) - (media?.[1] ?? Number.NaN)).toBeCloseTo(height, 0);
      expect(inspection.pages[0]?.rotate).toBe(0);
      expect(inspection.links).toHaveLength(3);
      const uris = inspection.links.map((link) => link.uri);
      expect(uris).toContain(LINK_FIXTURE_URIS.primary);
      expect(uris).toContain(LINK_FIXTURE_URIS.secondary);
      expect(uris).toContain(LINK_FIXTURE_URIS.indirect);
      for (const link of inspection.links) {
        expect(link.rect).toHaveLength(4);
        expect(link.pageIndex).toBe(0);
      }
      expect(inspection.text).toHaveLength(1);
      expect(inspection.text[0]?.pageIndex).toBe(0);
    }),
  );

  it.effect("matches corpus fixture page counts and media boxes", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      for (const name of CORPUS_FIXTURE_NAMES) {
        const inspection = yield* core.inspect(readFixture(name), { text: false, links: false });
        const expectedCount =
          name === "habilitacao-150.pdf"
            ? 150
            : name === "rotated-cropped.pdf"
              ? 2
              : name === "takumi-declaration.pdf"
                ? 3
                : 1;
        expect(inspection.pages).toHaveLength(expectedCount);
        const [width, height] = LITEPARSE_DIMS[name];
        const media = inspection.pages[0]?.mediaBox;
        expect((media?.[2] ?? Number.NaN) - (media?.[0] ?? Number.NaN)).toBeCloseTo(width, 0);
        expect((media?.[3] ?? Number.NaN) - (media?.[1] ?? Number.NaN)).toBeCloseTo(height, 0);
      }
    }),
  );

  it.effect("returns rotated page metadata and rotated link uri", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const inspection = yield* core.inspect(readFixture("rotated-cropped.pdf"), {
        text: false,
        links: true,
      });
      expect(inspection.pages).toHaveLength(2);
      expect(inspection.pages[0]?.rotate).toBe(90);
      expect(inspection.pages[1]?.rotate).toBe(270);
      expect(inspection.links.every((link) => link.uri === LINK_FIXTURE_URIS.rotated)).toBe(true);
    }),
  );

  it.effect("skips links and text unless requested", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const inspection = yield* core.inspect(readFixture("links.pdf"), {
        text: false,
        links: false,
      });
      expect(inspection.pages).toHaveLength(1);
      expect(inspection.links).toHaveLength(0);
      expect(inspection.text).toHaveLength(0);
    }),
  );

  it.effect("restricts text to the requested page indexes", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const inspection = yield* core.inspect(readFixture("rotated-cropped.pdf"), {
        text: true,
        links: false,
        pageIndexes: [0],
      });
      expect(inspection.text).toHaveLength(1);
      expect(inspection.text[0]?.pageIndex).toBe(0);
    }),
  );

  it.effect("returns arrays that survive later calls", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const first = yield* core.inspect(readFixture("links.pdf"), { text: true, links: true });
      const snapshot = first.text.map((page) => [...page.rects]);
      yield* Effect.forEach(CORPUS_FIXTURE_NAMES.slice(0, 4), (name) =>
        core.inspect(readFixture(name), { text: true, links: true }),
      );
      expect(first.text.map((page) => [...page.rects])).toEqual(snapshot);
    }),
  );

  it.effect("inspects text of every page of the largest corpus fixture", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const inspection = yield* core.inspect(readFixture("habilitacao-150.pdf"), {
        text: true,
        links: true,
      });
      expect(inspection.text).toHaveLength(inspection.pages.length);
      expect(inspection.text.every((page) => page.offsets.length > 1)).toBe(true);
    }),
  );

  it.effect("inspects documents beyond the default item limits like text extraction", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const inspection = yield* core.inspect(manyItemsFixture(9, 12_000), {
        text: true,
        links: false,
      });
      expect(inspection.text).toHaveLength(9);
      expect(inspection.text.every((page) => page.offsets.length === 12_001)).toBe(true);
    }),
  );

  it.effect("splits runs by position and style and reports bold and italic per item", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = styledFixture();
      const runs = yield* core.inspect(pdf, { text: true, links: false, runs: true });
      expect(runs.text.map(textItems)).toEqual([
        [
          { text: "17/06/2026 15:39:26", style: 1 },
          { text: "MENSAGEM", style: 1 },
          { text: "Marca:", style: 0 },
          { text: "ACME", style: 1 },
          { text: "Nota", style: 2 },
        ],
        [],
        [
          { text: "LOTE", style: 1 },
          { text: "50", style: 1 },
          { text: "ABCD", style: 0 },
        ],
      ]);
      expect(Array.from(runs.text[0]?.rects.slice(5, 6) ?? [])).toEqual([122]);

      const merged = yield* core.inspect(pdf, { text: true, links: false });
      const lines = merged.text.map(textItems);
      expect(lines[0]?.map((item) => item.text)).toEqual([
        "17/06/2026 15:39:26    MENSAGEM",
        "Marca: ACME",
        "Nota",
      ]);
      expect(lines[0]?.map((item) => item.style)).toEqual([1, 0, 2]);
      expect(merged.text.every((page) => page.styles.length === page.offsets.length - 1)).toBe(
        true,
      );
    }),
  );

  it.effect("reports limit violations of a single page as limitExceeded", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const error = yield* Effect.flip(
        core.inspect(manyItemsFixture(1, 250_001), { text: true, links: false }),
      );
      expect(error.code).toBe(PdfCoreErrorCodeValue.limitExceeded);
      expect(error.status).toBe(3);
    }),
  );

  it.effect("returns UTF-16 item offsets that slice non-ASCII text directly", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const content =
        "BT /F1 10 Tf 1 0 0 1 20 700 Tm (a\\347\\343o) Tj 1 0 0 1 20 650 Tm (\\200 fim) Tj ET";
      const objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [5 0 R] /Count 1 >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F1 3 0 R >> >> >>",
      ];
      const sourceHeader = "%PDF-1.7\n";
      const sourceBodies = objects.map((body, index) => `${index + 1} 0 obj\n${body}\nendobj\n`);
      const sourceStarts = sourceBodies.reduce<number[]>(
        (list, chunk) => {
          list.push((list.at(-1) ?? 0) + chunk.length);
          return list;
        },
        [sourceHeader.length],
      );
      const offsets = sourceStarts.slice(0, sourceBodies.length);
      const xref = sourceStarts[sourceBodies.length] ?? sourceHeader.length;
      const source =
        `${sourceHeader}${sourceBodies.join("")}` +
        `xref\n0 6\n0000000000 65535 f \n` +
        offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
        `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      const inspection = yield* core.inspect(new TextEncoder().encode(source), {
        text: true,
        links: false,
      });
      const page = inspection.text[0];
      expect(page).toBeDefined();
      if (page === undefined) return;
      const items = Array.from({ length: page.offsets.length - 1 }, (_, index) =>
        page.text.slice(page.offsets[index], page.offsets[index + 1]),
      );
      expect(items).toEqual(["ação", "€ fim"]);
    }),
  );

  it.effect("rejects malformed input with a typed error", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const result = yield* Effect.result(
        core.inspect(new TextEncoder().encode("this is not a pdf"), { text: true, links: true }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(PdfCoreError);
        expect(result.failure.code).toBe(PdfCoreErrorCodeValue.invalidPdf);
        expect(result.failure.status).toBe(1);
        expect(result.failure.message.length).toBeGreaterThan(0);
      }
    }),
  );

  it.effect("rejects encrypted input with a typed error", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const error = yield* Effect.flip(
        core.inspect(encryptedFixture(), { text: false, links: false }),
      );
      expect(error.code).toBe(PdfCoreErrorCodeValue.encryptedPdf);
      expect(error.status).toBe(2);
    }),
  );

  it.effect("rejects empty input with a typed error", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const error = yield* Effect.flip(
        core.inspect(new Uint8Array(0), { text: false, links: false }),
      );
      expect(error.code).toBe(PdfCoreErrorCodeValue.invalidPdf);
    }),
  );

  it.effect("rejects invalid options before touching the module", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const error = yield* Effect.flip(
        core.inspect(readFixture("links.pdf"), { text: true, links: true, pageIndexes: [-1] }),
      );
      expect(error.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
    }),
  );

  it.effect("serves concurrent inspections", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const results = yield* Effect.all(
        Array.from({ length: 16 }, () =>
          core.inspect(readFixture("links.pdf"), { text: true, links: true }),
        ),
        { concurrency: "unbounded" },
      );
      expect(results.every((inspection) => inspection.pages.length === 1)).toBe(true);
    }),
  );

  it.effect(
    "frees every wasm buffer on success and failure paths",
    () =>
      Effect.gen(function* () {
        const core = yield* PdfCore;
        const bulk = new Uint8Array(48 * 1024 * 1024);
        bulk.set(new TextEncoder().encode("%PDF-1.4\n"));
        const outcomes = yield* Effect.forEach(
          Array.from({ length: 100 }, (_, index) => index),
          (index) =>
            core
              .inspect(index % 10 === 9 ? readFixture("links.pdf") : bulk, {
                text: true,
                links: true,
              })
              .pipe(Effect.result),
        );
        const exhausted = outcomes.filter(
          (outcome) =>
            Result.isFailure(outcome) &&
            outcome.failure.code === PdfCoreErrorCodeValue.memoryExhausted,
        );
        expect(exhausted).toHaveLength(0);
        const after = yield* core.inspect(readFixture("links.pdf"), { text: false, links: false });
        expect(after.pages).toHaveLength(1);
      }),
    60_000,
  );

  it.effect("keeps each wasm engine within its size budget", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const tools = yield* fileSystem.readFile(wasmUrl.pathname);
      const signing = yield* fileSystem.readFile(signingWasmUrl.pathname);
      expect(tools.byteLength).toBeGreaterThan(signing.byteLength);
      expect(tools.byteLength).toBeLessThanOrEqual(MAX_TOOLS_WASM_BYTES);
      expect(signing.byteLength).toBeLessThanOrEqual(MAX_SIGNING_WASM_BYTES);
      const signingExports = new Set(
        WebAssembly.Module.exports(new WebAssembly.Module(new Uint8Array(signing))).map(
          (entry) => entry.name,
        ),
      );
      const toolsExports = new Set(
        WebAssembly.Module.exports(new WebAssembly.Module(new Uint8Array(tools))).map(
          (entry) => entry.name,
        ),
      );
      for (const name of [
        "pdf_core_optimize",
        "pdf_core_overlay",
        "pdf_core_redact",
        "pdf_core_embed_ocr_text_layer",
        "pdf_core_decrypt",
        "pdf_core_diff",
        "pdf_core_sanitize",
      ]) {
        expect(toolsExports.has(name)).toBe(true);
        expect(signingExports.has(name)).toBe(false);
      }
      const compose = yield* fileSystem.readFile(composeWasmUrl.pathname);
      expect(compose.byteLength).toBeLessThanOrEqual(MAX_COMPOSE_WASM_BYTES);
      const art = yield* fileSystem.readFile(composeArtWasmUrl.pathname);
      expect(art.byteLength).toBeGreaterThan(compose.byteLength);
      expect(art.byteLength).toBeLessThanOrEqual(MAX_COMPOSE_ART_WASM_BYTES);
      const codecs = yield* fileSystem.readFile(codecsWasmUrl.pathname);
      expect(codecs.byteLength).toBeLessThanOrEqual(MAX_CODECS_WASM_BYTES);
    }),
  );

  it.effect("loads the tools core on demand for book and planned book extraction", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bytes = yield* fileSystem.readFile(wasmUrl.pathname);
      const load = yield* makeLazyPdfCore(Effect.promise(() => WebAssembly.compile(bytes)));
      const core = yield* load;
      const pdf = readFixture("links.pdf");
      const range = { start: 0, end: 1 };
      const book = yield* core.book(pdf, range);
      expect(book.pages).toBe(1);
      expect(book.markdown.length).toBeGreaterThan(0);
      const plan = yield* core.bookPlan(pdf);
      expect(yield* core.bookPlanned(pdf, plan.index, range)).toEqual(book);
    }),
  );

  it.effect("inspects with the signing engine and rejects a tools operation", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bytes = yield* fileSystem.readFile(signingWasmUrl.pathname);
      const module = yield* Effect.promise(() => WebAssembly.compile(bytes));
      const core = yield* makePdfCore(module);
      const inspected = yield* core.inspect(readFixture("links.pdf"), {
        text: false,
        links: false,
      });
      expect(inspected.pages).toHaveLength(1);
      const error = yield* Effect.flip(core.optimize(readFixture("links.pdf")));
      expect(error.code).toBe(PdfCoreErrorCodeValue.unsupportedFeature);
      expect(error.operation).toBe(PdfCoreOperationValue.optimize);

      const exportNames = WebAssembly.Module.exports(module).map((item) => item.name);
      expect(exportNames.filter((name) => /_(alloc|free)$/.test(name)).sort()).toEqual([
        "sk_alloc",
        "sk_free",
      ]);
      for (const toolsOnlyExport of [
        "pdf_core_overlay",
        "pdf_core_redact",
        "pdf_core_embed_ocr_text_layer",
        "pdf_core_decrypt",
        "pdf_core_diff",
        "pdf_core_sanitize",
      ]) {
        expect(exportNames).not.toContain(toolsOnlyExport);
      }
    }),
  );

  it.effect("propagates /UserUnit through WASM inspect into PlacementPage and pageSize", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const body = [
        "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /UserUnit 2.5 >>\nendobj\n",
      ].join("");
      const encoder = new TextEncoder();
      const head = `%PDF-1.7\n${body}`;
      const xref = encoder.encode(head).byteLength;
      const raw = `${head}xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
      const pdf = encoder.encode(raw);
      const inspected = yield* core.inspect(pdf, { text: false, links: false });
      expect(inspected.pages[0]?.userUnit).toBeCloseTo(2.5, 6);
      const context = placementContextFrom(
        inspected,
        { fields: [], revisions: [], rubrics: [] },
        { textPages: [], textLimited: false },
      );
      const placementPage = context.pages[0];
      if (placementPage === undefined) return yield* Effect.die("expected placement page");
      expect(placementPage.userUnit).toBeCloseTo(2.5, 6);
      expect(pageSize(placementPage)).toEqual({ width: 200, height: 100 });
      expect(pageSize(placementPage, { includeUserUnit: true })).toEqual({
        width: 500,
        height: 250,
      });
    }),
  );

  it.effect("returns standalone PDF payloads for offset inputs across rewrite calls", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const original = yield* core.create({ pages: [{ width: 100, height: 200 }] });
      const backing = new Uint8Array(original.length + 13).fill(255);
      backing.set(original, 7);
      const input = backing.subarray(7, 7 + original.length);
      const optimized = yield* core.optimize(input);
      const tooSmall = yield* core.optimizeToTargetSize(input, 1);
      const sanitized = yield* core.sanitizePdf(input);
      const redacted = yield* core.redact(input, {
        targets: [{ pageIndex: 0, rects: [[1, 1, 2, 2]] }],
      });
      expect(optimized.stats.outputBytes).toBe(optimized.bytes.length);
      expect(tooSmall.achieved).toBe(false);
      expect(tooSmall.originalBytes).toBe(input.length);
      expect(tooSmall.finalBytes).toBe(tooSmall.bytes.length);
      for (const { bytes } of [optimized, tooSmall, sanitized, redacted]) {
        expect(bytes.byteOffset).toBe(0);
        expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
        expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe("%PDF-");
        expect(new TextDecoder().decode(bytes.subarray(-10)).trimEnd()).toMatch(/%%EOF$/);
        expect((yield* core.inspect(bytes, { text: false, links: false })).pages).toHaveLength(1);
      }
      expect(input).toEqual(original);
    }),
  );

  it.effect("diffPdfs names what it could not compare instead of reporting equality", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const directory = join(PDF_CORE_FIXTURES_DIR, "../diff");
      const document = (name: string, side: string) =>
        new Uint8Array(readFileSync(join(directory, "pairs", `${name}-${side}.pdf`)));
      const rows = readFileSync(join(directory, "pairs.tsv"), "utf8").trim().split("\n").slice(1);
      yield* Effect.forEach(
        rows,
        (row) =>
          Effect.gen(function* () {
            const [name = "", verdict, reasons = ""] = row.split("\t");
            const report = yield* core.diffPdfs(document(name, "a"), document(name, "b"));
            const expected = reasons
              .split(",")
              .filter((reason) => reason !== "")
              .map((reason) => reason.charAt(0).toLowerCase() + reason.slice(1));
            expect(report.identical, name).toBe(false);
            expect(report.incompleteReasons, name).toEqual(expected);
            expect(report.pages[0]?.incompleteReasons, name).toEqual(expected);
            expect(report.pages[0]?.status === "incomplete", name).toBe(verdict === "incomplete");

            const same = yield* core.diffPdfs(document(name, "a"), document(name, "a"));
            expect(same.identical, name).toBe(true);
            expect(same.incompleteReasons, name).toEqual([]);
          }),
        { discard: true },
      );
    }),
  );

  it.effect("exposes tools-only WASM ABI operations cleanly", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const basePdf = readFixture("links.pdf");

      const targetResult = yield* core.optimizeToTargetSize(basePdf, basePdf.byteLength + 4096);
      expect(targetResult.achieved).toBe(true);
      expect(targetResult.finalBytes).toBe(targetResult.bytes.byteLength);

      const overlaid = yield* core.overlay(basePdf, {
        pageNumbers: { format: "P{page}/{total}", position: "bottomRight" },
        watermark: { text: "CONFIDENCIAL", opacity: 0.25 },
      });
      const overlaidText = yield* core.text(overlaid);
      expect(overlaidText[0]).toContain("CONFIDENCIAL");
      expect(overlaidText[0]).toContain("P1/1");

      const diffReport = yield* core.diffPdfs(basePdf, overlaid, {
        checkVisual: true,
        renderScale: 0.5,
      });
      expect(diffReport.identical).toBe(false);
      expect(diffReport.pages[0]?.status).toBe("textAndVisualChanged");

      const redacted = yield* core.redact(overlaid, {
        label: "LGPD",
        targets: [{ pageIndex: 0, rects: [[0, 0, 612, 792]] }],
      });
      expect(redacted.redactedPages).toBe(1);
      expect(redacted.redactedTextOps).toBeGreaterThan(0);

      const blank = yield* core.create({ pages: [{ width: 400, height: 600 }] });
      const withOcr = yield* core.embedOcrTextLayer(blank, [
        {
          pageIndex: 0,
          words: [{ rect: [50, 500, 220, 520], text: "Pregao Eletronico" }],
        },
      ]);
      const ocrText = yield* core.text(withOcr);
      expect(ocrText[0]).toContain("Pregao Eletronico");

      const sanitized = yield* core.sanitizePdf(withOcr, { stripHiddenText: true });
      expect(sanitized.stats.hiddenTextOpsRemoved).toBeGreaterThanOrEqual(1);
      const afterSanitize = yield* core.text(sanitized.bytes);
      expect(afterSanitize[0] ?? "").not.toContain("Pregao Eletronico");

      const decryptedPlain = yield* core.decryptPdf(blank, Redacted.make(""));
      expect(
        (yield* core.inspect(decryptedPlain, { text: false, links: false })).pages,
      ).toHaveLength(1);
    }),
  );

  it.effect("extracts OCR layer words back unchanged or fails with a typed error", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const words = readFileSync(join(PDF_CORE_FIXTURES_DIR, "../ocr-layer/words.txt"), "utf8")
        .trimEnd()
        .split("\n");
      const blank = yield* core.create({ pages: [{ width: 600, height: 800 }] });
      const layerOf = (texts: ReadonlyArray<string>) => [
        {
          pageIndex: 0,
          words: texts.map((text, row) => ({
            rect: [50, 766 - row * 20, 350, 780 - row * 20] as const,
            text,
          })),
        },
      ];

      const searchable = yield* core.embedOcrTextLayer(blank, layerOf(words));
      const inspection = yield* core.inspect(searchable, { text: true, links: false });
      const page = inspection.text[0];
      expect(page).toBeDefined();
      if (page === undefined) {
        return;
      }
      const extracted = Array.from({ length: page.offsets.length - 1 }, (_, index) =>
        page.text.slice(page.offsets[index], page.offsets[index + 1]),
      );
      expect(extracted).toEqual(words);

      const refused = yield* Effect.flip(core.embedOcrTextLayer(blank, layerOf(["a\u0000b"])));
      expect(refused).toBeInstanceOf(PdfCoreError);
      expect(refused.code).toBe(PdfCoreErrorCodeValue.invalidOptions);
    }),
  );

  it.effect("fails with a typed error when the module lacks the expected exports", () =>
    Effect.gen(function* () {
      const emptyModule = yield* Effect.promise(() =>
        WebAssembly.compile(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])),
      );
      const error = yield* Effect.flip(makePdfCore(emptyModule));
      expect(error.code).toBe(PdfCoreErrorCodeValue.wasmLoadFailed);
      expect(error.schemaName).toBe("PdfCoreExports");
    }),
  );
});
