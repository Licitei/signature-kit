import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { extractText, extractTextWithPdf } from "@signature-kit/engine/extract-text";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Parsers, parsersFileLayer, xlsxRows, xlsxSparseRows } from "@signature-kit/engine/parsers";
import type { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { Effect, Layer } from "effect";
import { parsersErrorMessages } from "@signature-kit/engine/wasm/config";
import { expectTypeOf } from "vitest";
import { readFile } from "node:fs/promises";

const bytes = (text: string) => new TextEncoder().encode(text);
const entry = (name: string, text: string) => ({ name, parts: [bytes(text)] });
const relations = (path: string, kind = "officeDocument") =>
  `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${kind}" Target="${path}"/></Relationships>`;

layer(parsersFileLayer.pipe(Layer.provide(NodeServices.layer)))(
  "standalone parser operations",
  (test) => {
    test.effect(
      "writes UTF-8 RFC 4180 and Brazilian spreadsheets with escaped delimiters and line endings",
      () =>
        Effect.gen(function* () {
          const api = yield* Parsers;
          const rows = [
            ["Nome", "Preço", "Contato"],
            ['João "J"; A, B', "1.234,50", "ana@example.org"],
            ["São\nPaulo", "0", ""],
          ];
          for (const format of ["excelBr", "rfc4180"] satisfies Array<"rfc4180" | "excelBr">) {
            for (const fields of [
              [["São Paulo, SP"]],
              [["São Paulo; SP"]],
              [["a"], [""]],
              [["a", ""]],
              [[""]],
              [['"a,b";\r\nc'], [';"d"']],
              [
                ["", "a;b", "c,d", ""],
                ["", "", "", ""],
              ],
            ]) {
              const roundTrip = yield* api.parseCsv(yield* api.writeCsv(fields, { format }), {
                hasHeader: false,
              });
              expect(roundTrip.rows).toEqual(fields);
              expect(roundTrip.diagnostics).toEqual([]);
            }
            const csv = yield* api.writeCsv(rows, { format });
            const parsed = yield* api.parseCsv(csv, { hasHeader: false });
            expect(parsed.hadBom).toBe(format === "excelBr");
            expect(parsed.delimiter).toBe(format === "excelBr" ? ";" : ",");
            expect(parsed.rows).toEqual(rows);
            const doc = yield* extractText(csv);
            expect(doc.format).toBe("csv");
            expect(doc.text).toBe(rows.map((row) => row.join("\t")).join("\n"));
          }
          const mixed = yield* api.parseCsv(bytes('A;B\r1;2\n3;4\r\n5;"sem fim'));
          expect(mixed.rows).toEqual([
            ["1", "2"],
            ["3", "4"],
            ["5", "sem fim"],
          ]);
          expect(mixed.diagnostics[0]?.code).toBe("unterminatedQuote");
        }),
    );
    test.effect("preserves worksheet names, sparse typed cells, styles, formulas and merges", () =>
      Effect.gen(function* () {
        const api = yield* Parsers;
        const file = yield* api.writeXlsx({
          sheets: [
            {
              name: "Ação & preço",
              rows: [
                {
                  rowNumber: 3,
                  cells: [
                    { column: 0, value: { kind: "text", value: ' <A & "B"> ' } },
                    { column: 1, value: { kind: "bool", value: false } },
                    {
                      column: 2,
                      value: { kind: "number", value: "3.00" },
                      formula: "IF(B3<1,3,0)",
                    },
                    { column: 3, value: { kind: "blank" } },
                    { column: 4, value: { kind: "error", value: "#DIV/0!" } },
                    { column: 26, value: { kind: "date", value: "2024-02-29T15:30:00" } },
                  ],
                },
              ],
              mergedRanges: [{ reference: "E3:F3" }],
            },
            {
              name: "Pessoas",
              rows: [
                {
                  rowNumber: 1,
                  cells: [{ column: 0, value: { kind: "text", value: "CPF 529.982.247-25" } }],
                },
              ],
            },
          ],
        });
        const book = yield* api.parseXlsx(file);
        expect(book.sheets[0]?.rows[0]?.cells.map((cell) => cell.reference)).toEqual([
          "A3",
          "B3",
          "C3",
          "D3",
          "E3",
          "AA3",
        ]);
        expect(book.sheets[0]?.rows[0]?.cells[2]?.formula).toBe("IF(B3<1,3,0)");
        expect(book.sheets[0]?.mergedRanges[0]?.reference).toBe("E3:F3");
        expect(yield* api.parseXlsx(yield* api.writeXlsx(book))).toEqual(book);
        expect(new TextDecoder().decode(yield* api.zipReadEntry(file, "xl/styles.xml"))).toContain(
          'numFmtId="22"',
        );
        const doc = yield* extractText(file);
        expect(doc.format).toBe("xlsx");
        expect(doc.sections.map((section) => section.name)).toEqual(["Ação & preço", "Pessoas"]);
        expect(doc.sections[0]?.text).toBe(
          ' <A & "B"> \tFALSE\t3.00\t\t#DIV/0!' + "\t".repeat(22) + "2024-02-29T15:30:00",
        );
        expect(doc.text).toContain("CPF 529.982.247-25");
        expect((yield* Effect.flip(api.writeXlsx({ sheets: [] }))).code).toBe(
          "xlsx.EMPTY_WORKBOOK",
        );
      }),
    );
    test.effect("writes serial 60 numerically and refuses conflicting worksheet data", () =>
      Effect.gen(function* () {
        const api = yield* Parsers;
        const sheet = {
          name: "Dados",
          rows: [
            {
              rowNumber: 1,
              cells: [
                { column: 0, value: { kind: "date", value: "1900-02-29" } },
                { column: 1, value: { kind: "date", value: "1900-02-29T12:00:00" } },
              ],
            },
          ],
        } satisfies Parameters<typeof api.writeXlsx>[0]["sheets"][number];
        const xlsx = yield* api.writeXlsx({ sheets: [sheet] });
        const xml = new TextDecoder().decode(
          yield* api.zipReadEntry(xlsx, "xl/worksheets/sheet1.xml"),
        );
        expect(xml).toContain('<c r="A1" s="1"><v>60</v></c>');
        expect(xml).toContain('<c r="B1" s="1"><v>60.5</v></c>');
        expect((yield* api.parseXlsx(xlsx)).sheets).toMatchObject([sheet]);
        expect(
          (yield* Effect.flip(api.writeXlsx({ sheets: [sheet, { ...sheet, name: "DADOS" }] })))
            .code,
        ).toBe("xlsx.INVALID_PACKAGE");
        expect(
          (yield* Effect.flip(
            api.writeXlsx({
              sheets: [
                {
                  ...sheet,
                  rows: sheet.rows.map((row) => ({ ...row, cells: [...row.cells, ...row.cells] })),
                },
              ],
            }),
          )).code,
        ).toBe("xlsx.INVALID_PACKAGE");
      }),
    );
    test.effect("propagates truncation and structured parser diagnostics", () =>
      Effect.gen(function* () {
        const api = yield* Parsers;
        expect(yield* extractText(bytes("<a>cut"))).toMatchObject({ truncated: true, text: "cut" });
        const docx = yield* api.zipCreate([
          entry("_rels/.rels", relations("word/document.xml")),
          entry("word/document.xml", "<w:document><w:body><w:p><w:r><w:t>cut</w:t></w:r></w:p>"),
        ]);
        expect(yield* extractText(docx)).toMatchObject({
          truncated: true,
          diagnostics: [{ code: "truncatedPart" }],
        });
        const xlsx = yield* api.zipCreate([
          entry("_rels/.rels", relations("xl/workbook.xml")),
          entry(
            "xl/workbook.xml",
            '<workbook><sheets><sheet name="Data" r:id="rId1"/></sheets></workbook>',
          ),
          entry("xl/_rels/workbook.xml.rels", relations("worksheets/sheet1.xml", "worksheet")),
          entry(
            "xl/worksheets/sheet1.xml",
            '<worksheet><sheetData><row><c r="C1"><v>2</v></c></row>',
          ),
        ]);
        expect(yield* extractText(xlsx)).toMatchObject({
          truncated: true,
          text: "\t\t2",
          diagnostics: [{ code: "truncatedPart", sheet: "Data" }],
        });
        expect(yield* extractText(bytes('a,"x'), { format: "csv" })).toMatchObject({
          truncated: false,
          diagnostics: [{ code: "unterminatedQuote", row: 0, column: 1 }],
        });
        expect(yield* extractText(bytes("{\\rtf1\\ansi\\ansicpg1251 text}"))).toMatchObject({
          truncated: false,
          diagnostics: [{ code: "unsupportedCodepage", codepage: 1251 }],
        });
      }),
    );
    test.effect("reports malformed extractText input with the schema name and issue", () =>
      Effect.gen(function* () {
        const options = yield* Effect.flip(
          extractText(bytes("text"), JSON.parse('{ "format": "pptx" }')),
        );
        expect(options).toMatchObject({
          _tag: "ParsersError",
          code: "invalidOptions",
          schemaName: "ExtractTextOptions",
          issueMessage: expect.stringContaining("format"),
        });
        expect(options.message).toBe(parsersErrorMessages["en-US"].invalidOptions);
        const input = yield* Effect.flip(extractText(JSON.parse('"text"')));
        expect(input).toMatchObject({
          code: "invalidOptions",
          schemaName: "ExtractTextBytes",
          issueMessage: expect.stringContaining("Uint8Array"),
        });
      }),
    );
    test.effect("uses only numeric styles for dates in both Excel calendars", () =>
      Effect.gen(function* () {
        const api = yield* Parsers;
        for (const date1904 of ["0", "true"]) {
          const file = yield* api.zipCreate([
            entry("_rels/.rels", relations("xl/workbook.xml")),
            entry(
              "xl/workbook.xml",
              `<workbook><workbookPr date1904="${date1904}"/><sheets><sheet name="Datas" r:id="rId1"/></sheets></workbook>`,
            ),
            entry("xl/_rels/workbook.xml.rels", relations("worksheets/sheet1.xml", "worksheet")),
            entry(
              "xl/styles.xml",
              '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd/mm/yyyy hh:mm"/><numFmt numFmtId="165" formatCode="[Red]&quot;R$ &quot;#,##0.00"/></numFmts><cellXfs><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>',
            ),
            entry(
              "xl/worksheets/sheet1.xml",
              '<worksheet><sheetData><row><c s="0"><v>60</v></c><c s="1" t="n"><v>61.5</v></c><c s="2"><v>999.90</v></c><c t="str" s="0"><v>60</v></c></row></sheetData></worksheet>',
            ),
          ]);
          expect(
            (yield* api.parseXlsx(file)).sheets[0]?.rows[0]?.cells.map((cell) => cell.value),
          ).toEqual([
            { kind: "date", value: date1904 === "0" ? "1900-02-29" : "1904-03-01" },
            {
              kind: "date",
              value: date1904 === "0" ? "1900-03-01T12:00:00" : "1904-03-02T12:00:00",
            },
            { kind: "number", value: "999.90" },
            { kind: "text", value: "60" },
          ]);
        }
      }),
    );
    test.effect("lists metadata and reads just one entry even with a damaged sibling", () =>
      Effect.gen(function* () {
        const api = yield* Parsers;
        const name = "Anexos/Declaração.xml";
        const good = "ação".repeat(100);
        const file = yield* api.zipCreate([
          { ...entry("bad", "bad"), compression: "store" },
          { ...entry(name, good), compression: "deflate" },
        ]);
        file[33] = 0;
        const list = yield* api.zipList(file);
        expect(list.map((item) => item.name)).toEqual(["bad", name]);
        expect(list[1]).toMatchObject({
          method: "deflate",
          uncompressedSize: bytes(good).length,
          isDirectory: false,
        });
        expect(list[1]?.compressedSize).toBeLessThan(bytes(good).length);
        expect(yield* api.zipReadEntry(file, name)).toEqual(bytes(good));
        expect((yield* Effect.flip(api.zipReadEntry(file, "bad"))).code).toBe("zip.CRC_MISMATCH");
        expect((yield* Effect.flip(api.zipReadEntry(file, "missing"))).code).toBe(
          "zip.ENTRY_NOT_FOUND",
        );
        expect((yield* Effect.flip(api.zipList(file, { maxEntries: 1 }))).code).toBe(
          "zip.LIMIT_EXCEEDED",
        );
        expect(
          (yield* Effect.flip(
            api.zipReadEntry(file, name, {
              maxCompressionRatio: 2,
              compressionRatioThresholdBytes: 1,
            }),
          )).code,
        ).toBe("zip.COMPRESSION_RATIO_EXCEEDED");
      }),
    );
    test.effect("decodes XML text and attributes once and leaves CDATA literal", () =>
      Effect.gen(function* () {
        const api = yield* Parsers;
        const xml = bytes('\ufeff<n:a id="A&amp;B">S&#227;o <![CDATA[&amp;]]><b/></n:a>');
        expect(yield* api.scanXml(xml)).toEqual({
          truncated: false,
          events: [
            { kind: "start", name: "n:a", attributes: [{ name: "id", value: "A&B" }] },
            { kind: "text", text: "São " },
            { kind: "cdata", text: "&amp;" },
            { kind: "empty", name: "b", attributes: [] },
            { kind: "end", name: "n:a" },
          ],
        });
        expect((yield* extractText(xml)).text).toBe("São &amp;");
        expect((yield* api.scanXml(bytes("<a>cut"))).truncated).toBe(true);
        expect((yield* Effect.flip(api.scanXml(xml, { maxDepth: 1 }))).code).toBe(
          "xml.MAX_DEPTH_EXCEEDED",
        );
        expect(
          (yield* Effect.flip(
            api.scanXml(bytes('<!DOCTYPE x [<!ENTITY e SYSTEM "file:///blocked">]><x>&e;</x>')),
          )).code,
        ).toBe("xml.DTD_FORBIDDEN");
      }),
    );
    test.effect("extracts visible DOCX lists and tables, RTF, Markdown and plain text", () =>
      Effect.gen(function* () {
        const api = yield* Parsers;
        const docx = yield* api.zipCreate([
          entry("_rels/.rels", relations("word/document.xml")),
          entry(
            "word/document.xml",
            '<w:document><w:body><w:p><w:pPr><w:numPr><w:ilvl w:val="2"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>São Paulo</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>CEP 01001-000</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
          ),
        ]);
        const doc = yield* extractText(docx);
        expect(doc.format).toBe("docx");
        expect(doc.sections).toEqual([
          { kind: "listItem", text: "São Paulo" },
          { kind: "table", text: "CEP 01001-000" },
        ]);
        expect(doc.text).toContain("CEP 01001-000");
        const rtf = yield* extractText(
          bytes(String.raw`{\rtf1\ansi{\*\custom oculto}A\'e7\u227?o\par nova}`),
        );
        expect([rtf.format, rtf.text]).toEqual(["rtf", "Ação\nnova"]);
        expect((yield* extractText(bytes("# Contrato\nTexto"))).format).toBe("md");
        expect((yield* extractText(bytes("\ufeffação"))).text).toBe("ação");
        expect((yield* extractText(bytes("# Texto"), { format: "txt" })).format).toBe("txt");
        expect((yield* Effect.flip(extractText(Uint8Array.of(255)))).code).toBe("invalidUtf8");
        expect(
          (yield* Effect.flip(extractText(yield* api.zipCreate([entry("other", "x")])))).code,
        ).toBe("unsupportedFormat");
      }),
    );
    test.effect("extracts PDF text only through the explicit PdfCore entry point", () =>
      Effect.gen(function* () {
        const pdf = yield* Effect.promise(() =>
          readFile(
            new URL(
              "../../../../crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf",
              import.meta.url,
            ),
          ),
        );
        expect((yield* Effect.flip(extractText(pdf))).code).toBe("pdfCoreRequired");
        expect(
          (yield* Effect.flip(
            extractText(pdf).pipe(
              Effect.provide(pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer))),
            ),
          )).code,
        ).toBe("pdfCoreRequired");
        const doc = yield* extractTextWithPdf(pdf).pipe(
          Effect.provide(pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer))),
        );
        expect(doc.format).toBe("pdf");
        expect(doc.text).toContain("Declaração");
        expect(doc.sections).toEqual([{ kind: "page", pageIndex: 0, text: doc.text }]);
        const explicit = extractTextWithPdf(pdf);
        expectTypeOf<Effect.Services<typeof explicit>>().toEqualTypeOf<Parsers | PdfCore>();
        expect(
          yield* explicit.pipe(
            Effect.provide(pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer))),
          ),
        ).toEqual(doc);
      }),
    );
    test.effect("sniffs comma prose as text and keeps tabular CSV across UTF-8 boundaries", () =>
      Effect.gen(function* () {
        for (const prose of [
          "Prezado senhor, conforme edital, anexo 1.\nInformamos, portanto, o seguinte.\n",
          "Prezado senhor, conforme edital, anexo 1.\nInformamos, portanto, o seguinte.\nAtenciosamente, a comissão, de licitação.\n",
        ]) {
          expect((yield* extractText(bytes(prose))).format).toBe("txt");
        }
        expect((yield* extractText(bytes("nome;valor\nCadeira;10\nMesa;20\n"))).format).toBe("csv");
        expect((yield* extractText(bytes("item,qtd\nmesa,2\n"))).format).toBe("csv");
        const wide = bytes("chave;" + "ção;preço;situação\n".repeat(400));
        expect((wide[4096] ?? 0) & 0xc0).toBe(0x80);
        expect((yield* extractText(wide)).format).toBe("csv");
      }),
    );
    test.effect("sniffs a Node Buffer without mutating the caller's bytes", () =>
      Effect.gen(function* () {
        const input = Buffer.from(
          `Prezado senhor, conforme edital, anexo ${"ção ".repeat(1300)}.\n`,
          "utf8",
        );
        expect(input.byteLength).toBeGreaterThan(5200);
        const original = Buffer.from(input);
        const doc = yield* extractText(input);
        expect(Buffer.compare(input, original)).toBe(0);
        expect(doc.format).toBe("txt");
        expect(doc.text.startsWith("Prezado senhor, conforme edital, anexo ção ção")).toBe(true);
      }),
    );
    test.effect("compacts far sparse spreadsheet columns", () =>
      Effect.gen(function* () {
        const api = yield* Parsers;
        const text = (column: number) => ({ column, value: { kind: "text" as const, value: "x" } });
        const file = yield* api.writeXlsx({
          sheets: [
            {
              name: "Esparsa",
              rows: [
                { rowNumber: 1, cells: [text(0), text(16383)] },
                { rowNumber: 2, cells: [text(16383)] },
                { rowNumber: 3, cells: [text(0), text(64)] },
              ],
            },
          ],
        });
        expect((yield* extractText(file)).text).toBe(`x\tx\n\tx\nx${"\t".repeat(64)}x`);
      }),
    );
    test.effect("writes matrix sheets and reads them back as sparse 2D rows", () =>
      Effect.gen(function* () {
        const api = yield* Parsers;
        const xlsx = yield* api.writeXlsx({
          sheets: [
            {
              name: "Matriz",
              rows: [
                ["Item", "Qtd", "Ativo", "Entrega", null],
                ["Cadeira", 0.1 + 0.2, true, { kind: "date", value: "2026-02-01" }],
                [],
                ["Mesa", 12345678901234, false, undefined, "fim"],
              ],
              mergedRanges: ["A1:B1", { reference: "D4:E4" }],
            },
            {
              name: "Rica",
              rows: [
                { rowNumber: 2, cells: [{ column: 1, value: { kind: "text", value: "B2" } }] },
              ],
              mergedRanges: [{ reference: "B2:C2" }],
            },
          ],
        });
        const workbook = yield* api.parseXlsx(xlsx);
        const [matrix, rich] = workbook.sheets;
        if (matrix === undefined || rich === undefined) return yield* Effect.die("missing sheets");
        expect(matrix.mergedRanges.map(({ reference }) => reference)).toEqual(["A1:B1", "D4:E4"]);
        expect(matrix.rows[0]?.cells.at(-1)).toMatchObject({ column: 4, value: { kind: "blank" } });
        expect(yield* xlsxRows(matrix)).toEqual([
          ["Item", "Qtd", "Ativo", "Entrega", ""],
          ["Cadeira", "0.30000000000000004", "TRUE", "2026-02-01", ""],
          ["", "", "", "", ""],
          ["Mesa", "12345678901234", "FALSE", "", "fim"],
        ]);
        expect(yield* xlsxRows(matrix, { values: "raw", empty: "-" })).toEqual([
          ["Item", "Qtd", "Ativo", "Entrega", "-"],
          ["Cadeira", 0.30000000000000004, true, "2026-02-01", "-"],
          ["-", "-", "-", "-", "-"],
          ["Mesa", 12345678901234, false, "-", "fim"],
        ]);
        expect(yield* xlsxRows(rich)).toEqual([
          ["", ""],
          ["", "B2"],
        ]);
        expect(yield* xlsxRows({ ...rich, rows: [] })).toEqual([]);
        const invalid = yield* Effect.flip(
          api.writeXlsx({ sheets: [{ name: "Inválida", rows: [[Number.NaN]] }] }),
        );
        expect(invalid.code).toBe("invalidOptions");
      }),
    );
    test.effect("creates ZIP entries from UTF-8 text, bytes and parts", () =>
      Effect.gen(function* () {
        const api = yield* Parsers;
        const archive = yield* api.zipCreate([
          { name: "leia-me.txt", data: "Olá, ZIP ✓" },
          { name: "dados.bin", data: new Uint8Array([1, 2, 3]), compression: "store" },
          { name: "partes.txt", parts: [bytes("a"), bytes("b")] },
        ]);
        const listed = yield* api.zipList(archive);
        expect(listed.map(({ name }) => name)).toEqual(["leia-me.txt", "dados.bin", "partes.txt"]);
        expect(listed[1]?.method).toBe("store");
        expect(new TextDecoder().decode(yield* api.zipReadEntry(archive, "leia-me.txt"))).toBe(
          "Olá, ZIP ✓",
        );
        expect(yield* api.zipReadEntry(archive, "dados.bin")).toEqual(new Uint8Array([1, 2, 3]));
        expect(new TextDecoder().decode(yield* api.zipReadEntry(archive, "partes.txt"))).toBe("ab");
      }),
    );
    test.effect("keeps sparse sheets sparse and caps dense row views", () =>
      Effect.gen(function* () {
        const api = yield* Parsers;
        const stray = yield* api.parseXlsx(
          yield* api.writeXlsx({
            sheets: [
              {
                name: "Esparsa",
                rows: [
                  { rowNumber: 1, cells: [{ column: 0, value: { kind: "text", value: "A1" } }] },
                  {
                    rowNumber: 1048576,
                    cells: [{ column: 16383, value: { kind: "text", value: "XFD1048576" } }],
                  },
                ],
              },
            ],
          }),
        );
        const [sheet] = stray.sheets;
        if (sheet === undefined) return yield* Effect.die("missing sheet");
        expect(yield* Effect.flip(xlsxRows(sheet))).toMatchObject({ code: "limitExceeded" });
        expect(Array.from(xlsxSparseRows(sheet))).toEqual([
          { rowNumber: 1, cells: [{ column: 0, value: "A1" }] },
          { rowNumber: 1048576, cells: [{ column: 16383, value: "XFD1048576" }] },
        ]);
        const wide: Parameters<typeof xlsxSparseRows>[0] = {
          name: "Larga",
          truncated: false,
          mergedRanges: [],
          rows: Array.from({ length: 1000 }, (_, row) => ({
            rowNumber: row + 1,
            cells: Array.from({ length: 80 }, (_, column) => ({
              column,
              reference: `R${row + 1}C${column + 1}`,
              value: { kind: "number", value: String(row * 80 + column) },
            })),
          })),
        };
        const dense = yield* xlsxRows(wide, { values: "raw" });
        expect(dense).toHaveLength(1000);
        expect(dense[999]?.[79]).toBe(79_999);
        expect(yield* Effect.flip(xlsxRows(wide, { maxCells: 79_999 }))).toMatchObject({
          code: "limitExceeded",
        });
        const blank = { ...wide, rows: [{ rowNumber: 4, cells: [] }] };
        expect(yield* Effect.flip(xlsxRows(blank, { maxCells: 1 }))).toMatchObject({
          code: "limitExceeded",
        });
        expect(yield* xlsxRows(blank, { maxCells: 4 })).toEqual([[], [], [], []]);
      }),
    );
  },
);
