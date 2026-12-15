import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer, it } from "@effect/vitest";
import {
  Parsers,
  parsersBytesLayer,
  parsersFileLayer,
  parsersModuleLayer,
} from "@signature-kit/engine/parsers";
import { Effect, Fiber, Layer } from "effect";
import { readFile } from "node:fs/promises";

const bytes = (value: string) => new TextEncoder().encode(value);
const entry = (name: string, body: string) => ({ name, parts: [bytes(body)] });
const relationships = (target: string, type = "officeDocument") =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/></Relationships>`;

it.effect("loads an independent parser module within the size budget", () =>
  Effect.gen(function* () {
    const wasm = yield* Effect.promise(() =>
      readFile(new URL("../dist/wasm/parsers.wasm", import.meta.url)),
    );
    expect(wasm.byteLength).toBeLessThan(200_000);
    const module = yield* Effect.promise(() => WebAssembly.compile(wasm));
    expect(WebAssembly.Module.imports(module)).toEqual([
      { module: "env", name: "sk_trace_now", kind: "function" },
    ]);
    expect(
      WebAssembly.Module.exports(module)
        .filter((item) => item.kind === "function")
        .map((item) => item.name)
        .sort(),
    ).toEqual(["parsers_run", "sk_alloc", "sk_free", "sk_trace_drain", "sk_trace_enable"]);
    const csv = yield* Parsers.use((service) => service.parseCsv(bytes("one,two"))).pipe(
      Effect.provide(parsersBytesLayer(wasm)),
    );
    expect(csv.headers).toEqual(["one", "two"]);
    const precompiled = yield* Parsers.use((service) => service.parseCsv(bytes("one,two"))).pipe(
      Effect.provide(parsersModuleLayer(module)),
    );
    expect(precompiled).toEqual(csv);
    const error = yield* Effect.flip(
      Effect.service(Parsers).pipe(Effect.provide(parsersBytesLayer(bytes("invalid")))),
    );
    expect(error.code).toBe("wasmLoadFailed");
  }),
);

for (const size of [4, 16]) {
  it.effect(`rejects a ZIP part resized from 12 to ${size} bytes during instantiation`, () =>
    Effect.gen(function* () {
      const parsers = yield* Parsers;
      const buffer = new ArrayBuffer(12, { maxByteLength: 16 });
      const part = new Uint8Array(buffer);
      part.fill(42);
      const fiber = yield* Effect.forkChild(parsers.zipCreate([{ name: "data", parts: [part] }]), {
        startImmediately: true,
      });
      buffer.resize(size);
      const failure = yield* Effect.flip(Fiber.join(fiber));
      expect(failure.code).toBe("invalidOptions");
      const archive = yield* parsers.zipCreate([{ name: "data", parts: [part] }]);
      expect(yield* parsers.zipReadEntry(archive, "data")).toEqual(part);
    }).pipe(Effect.provide(parsersFileLayer), Effect.provide(NodeServices.layer)),
  );
}

layer(parsersFileLayer.pipe(Layer.provide(NodeServices.layer)))(
  "standalone document parsers",
  (test) => {
    test.effect(
      "sniffs Brazilian CSV, retains quoted fields and diagnoses incomplete records",
      () =>
        Effect.gen(function* () {
          const parsers = yield* Parsers;
          const csv = yield* parsers.parseCsv(bytes('\ufeffitem;preço\r\n"pão; café";3,50'));
          expect(csv).toEqual({
            delimiter: ";",
            hadBom: true,
            headers: ["item", "preço"],
            rows: [["pão; café", "3,50"]],
            diagnostics: [],
          });
          expect(
            yield* parsers.parseCsv(bytes("x\ty\n1\t2"), { delimiter: "\t", hasHeader: false }),
          ).toMatchObject({
            headers: null,
            delimiter: "\t",
            rows: [
              ["x", "y"],
              ["1", "2"],
            ],
          });
          const malformed = yield* parsers.parseCsv(bytes('a,b\n1,"missing'), { delimiter: "," });
          expect(malformed.diagnostics).toMatchObject([{ code: "unterminatedQuote" }]);
        }),
    );
    test.effect("enforces byte, row, column and encoding bounds", () =>
      Effect.gen(function* () {
        const { parseCsv } = yield* Parsers;
        const data = bytes("a,b\n1,2");
        expect((yield* Effect.flip(parseCsv(data, { maxBytes: 1 }))).code).toBe(
          "csv.DOCUMENT_TOO_LARGE",
        );
        expect((yield* Effect.flip(parseCsv(data, { maxRows: 1 }))).code).toBe("csv.TOO_MANY_ROWS");
        expect((yield* Effect.flip(parseCsv(data, { maxColumns: 1 }))).code).toBe(
          "csv.TOO_MANY_COLUMNS",
        );
        expect((yield* Effect.flip(parseCsv(data, { maxRows: -1 }))).code).toBe("invalidOptions");
        expect((yield* Effect.flip(parseCsv(Uint8Array.of(255)))).code).toBe("csv.INVALID_UTF8");
      }),
    );
    test.effect(
      "retains sparse XLSX coordinates, all scalar kinds, formulas, merges and diagnostics",
      () =>
        Effect.gen(function* () {
          const parsers = yield* Parsers;
          const archive = yield* parsers.zipCreate([
            entry("_rels/.rels", relationships("xl/workbook.xml")),
            entry(
              "xl/workbook.xml",
              '<workbook><sheets><sheet name="Items" r:id="rId1"/><sheet name="Missing" r:id="rId2"/></sheets></workbook>',
            ),
            entry(
              "xl/_rels/workbook.xml.rels",
              relationships("worksheets/sheet1.xml", "worksheet"),
            ),
            entry(
              "xl/worksheets/sheet1.xml",
              '<worksheet><sheetData><row r="3"><c r="A3" t="inlineStr"><is><t>Item</t></is></c><c r="B3"><f>1+2</f><v>3.00</v></c><c r="C3" t="b"><v>1</v></c><c r="D3" t="d"><v>2026-02-01</v></c><c r="E3" t="e"><v>#N/A</v></c><c r="G3"/></row></sheetData><mergeCells><mergeCell ref="A4:B4"/></mergeCells></worksheet>',
            ),
          ]);
          const doc = yield* parsers.parseXlsx(archive);
          expect(doc.sheets[0]).toMatchObject({
            name: "Items",
            rows: [
              {
                rowNumber: 3,
                cells: [
                  { column: 0, value: { kind: "text", value: "Item" } },
                  { reference: "B3", formula: "1+2", value: { kind: "number", value: "3.00" } },
                  { value: { kind: "bool", value: true } },
                  { value: { kind: "date", value: "2026-02-01" } },
                  { value: { kind: "error", value: "#N/A" } },
                  { column: 6, value: { kind: "blank" } },
                ],
              },
              { rowNumber: 4, cells: [{ reference: "A4", value: { kind: "blank" } }] },
            ],
            mergedRanges: [{ reference: "A4:B4", startCol: 0, endCol: 1, startRow: 4, endRow: 4 }],
          });
          expect(doc.diagnostics).toMatchObject([
            { code: "missingWorksheetPart", sheet: "Missing" },
          ]);
          expect(
            (yield* Effect.flip(parsers.parseXlsx(archive, { zip: { maxEntries: 1 } }))).code,
          ).toBe("xlsx.INVALID_PACKAGE");
          expect(
            (yield* Effect.flip(parsers.parseXlsx(archive, { xml: { maxBytes: 1 } }))).code,
          ).toBe("xlsx.INVALID_XML");
        }),
    );
    test.effect("preserves DOCX block order, table spans and truncation", () =>
      Effect.gen(function* () {
        const { parseDocx, zipCreate } = yield* Parsers;
        const create = (body: string) =>
          zipCreate([
            entry("_rels/.rels", relationships("word/document.xml")),
            entry("word/document.xml", body),
          ]);
        const archive = yield* create(
          '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Title</w:t></w:r></w:p><w:p><w:r><w:t>Hello</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Total</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
        );
        expect(yield* parseDocx(archive)).toMatchObject({
          blocks: [
            { kind: "heading", level: 1, text: "Title" },
            { kind: "paragraph", text: "Hello" },
            { kind: "table", rows: [{ cells: [{ text: "Total", colSpan: 2, rowSpan: 1 }] }] },
          ],
          diagnostics: [],
        });
        const partial = yield* create("<document><body><p><r><t>First</t></r></p><p><r><t>cut");
        expect((yield* parseDocx(partial)).diagnostics).toEqual([{ code: "truncatedPart" }]);
        expect((yield* Effect.flip(parseDocx(archive, { xml: { maxDepth: 1 } }))).code).toBe(
          "docx.INVALID_XML",
        );
      }),
    );
    test.effect("decodes RTF text, paragraphs and CP1252 with typed failures", () =>
      Effect.gen(function* () {
        const { parseRtf } = yield* Parsers;
        const input = bytes(String.raw`{\rtf1\ansi\ansicpg1252 Pre\u231?o\par \'80 42}`);
        expect(yield* parseRtf(input)).toEqual({
          codepage: 1252,
          paragraphs: ["Preço", "€ 42"],
          text: "Preço\n€ 42",
          diagnostics: [],
        });
        expect((yield* parseRtf(bytes(String.raw`{\rtf1\ansicpg1251 Text}`))).diagnostics).toEqual([
          { code: "unsupportedCodepage", codepage: 1251 },
        ]);
        expect((yield* Effect.flip(parseRtf(input, { maxBytes: 1 }))).code).toBe(
          "rtf.DOCUMENT_TOO_LARGE",
        );
        expect(
          (yield* Effect.flip(parseRtf(bytes(String.raw`{\rtf1{{hello}}}`), { maxDepth: 1 }))).code,
        ).toBe("rtf.MAX_DEPTH_EXCEEDED");
        expect((yield* Effect.flip(parseRtf(bytes("junk")))).code).toBe("rtf.INVALID_HEADER");
      }),
    );
    test.effect(
      "round-trips ZIP parts and rejects malformed, oversized and traversal archives",
      () =>
        Effect.gen(function* () {
          const { zipCreate, zipExtract, zipList, zipReadEntry } = yield* Parsers;
          const archive = yield* zipCreate(
            [{ name: "xx/a.xml", parts: [bytes("<a"), bytes("/>")] }],
            { defaultCompression: "store", forceZip64: true },
          );
          const extracted = yield* zipExtract(archive);
          expect(extracted).toMatchObject([
            { name: "xx/a.xml", method: "store", bytes: bytes("<a/>"), uncompressedSize: 4 },
          ]);
          expect(
            (yield* Effect.flip(zipExtract(archive, { maxTotalUncompressedBytes: 2 }))).code,
          ).toBe("zip.LIMIT_EXCEEDED");
          expect((yield* Effect.flip(zipExtract(bytes("junk")))).code).toMatch(/^zip\./);
          const unsafe = Buffer.from(archive);
          const occurrences = (from: number): ReadonlyArray<number> => {
            const index = unsafe.indexOf("xx/a.xml", from);
            return index === -1 ? [] : [index, ...occurrences(index + 1)];
          };
          for (const index of occurrences(0)) unsafe.write("..", index);
          expect((yield* Effect.flip(zipExtract(unsafe))).code).toBe("zip.UNSAFE_PATH");
          expect((yield* Effect.flip(zipList(unsafe))).code).toBe("zip.UNSAFE_PATH");
          expect((yield* Effect.flip(zipReadEntry(unsafe, "../a.xml"))).code).toBe(
            "zip.UNSAFE_PATH",
          );
        }),
    );
  },
);
