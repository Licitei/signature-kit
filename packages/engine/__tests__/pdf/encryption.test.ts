import { Buffer } from "node:buffer";
import { createCipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { Effect, Fiber, Layer, Redacted } from "effect";

import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import type { PdfCoreLazyStats } from "../../dist/wasm/tool-schemas.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore, pdfCoreBytesSource } from "../../dist/wasm/pdf-core.js";
import {
  contents,
  encryptedTrailer,
  fixture,
  indirect,
  link,
  pageObjects,
  pdf,
  stream,
  vectors,
  xrefTablePdf,
} from "../fixtures/encrypted-pdf.js";

const testLayer = pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer));
const r5Dictionary =
  "<< /Filter /Standard /V 5 /R 5 /Length 256 /P -4 /CF << /StdCF << /CFM /AESV3 /Length 32 >> >> /StmF /StdCF /StrF /StdCF /O <e4d6d5b2a2947349dbbc4249299f3041858d7d89ba6346419647c0a029dcba5d03030303030303030404040404040404> /OE <932a9f5784cb9df715be698c54c55a24e074e8f744c91f93311811d23ce2d560> /U <04abc8821a06e5a30937967d11ad10221cb5ac3b5273e434f1284ee87129a06101010101010101010202020202020202> /UE <cc5f7293e47e8dc660b3a972b87100e86a48123ee4da35816d7f8dd8b68983b3> /Perms <c9182b8a74a17d69a434f7ea9ff44b68> >>";

const aes256 = (data: Buffer, padding = true): Buffer => {
  const iv = Buffer.alloc(16, 0x19);
  const cipher = createCipheriv("aes-256-cbc", Buffer.alloc(32, 0x3a), iv);
  cipher.setAutoPadding(padding);
  return Buffer.concat([iv, cipher.update(data), cipher.final()]);
};

const xrefRow = (type: number, offset: number, index: number): Buffer => {
  const row = Buffer.alloc(7);
  row.writeUInt8(type);
  row.writeUInt32BE(offset, 1);
  row.writeUInt16BE(index, 5);
  return row;
};

const encryptedObjectStreamPdf = (): Buffer => {
  const uri = "(https://example.test)";
  const filters = " /Filter /FlateDecode";
  const members = aes256(deflateSync(`4 0 ${link(uri)}`));
  const objects = [
    ...pageObjects(aes256(deflateSync(contents)), uri, filters),
    r5Dictionary,
    stream(members, ` /Type /ObjStm /N 1 /First 4${filters}`),
  ];
  const header = "%PDF-1.7\n";
  const chunks = objects.map((object, index) => (index === 3 ? "" : indirect(index + 1, object)));
  const starts = chunks.reduce(
    (list, chunk) => {
      list.push((list.at(-1) ?? 0) + chunk.length);
      return list;
    },
    [header.length],
  );
  const rows = chunks.map((_, index) =>
    index === 3 ? xrefRow(2, 8, 0) : xrefRow(1, starts[index] ?? 0, 0),
  );
  const startxref = starts.at(-1) ?? header.length;
  const xref = deflateSync(
    Buffer.concat([xrefRow(0, 0, 65535), ...rows, xrefRow(1, startxref, 0)]),
  );
  const trailer = indirect(
    9,
    stream(xref, ` /Type /XRef /Size 10 /Root 1 0 R /W [1 4 2]${encryptedTrailer}${filters}`),
  );
  return Buffer.from(
    `${header}${chunks.join("")}${trailer}startxref\n${startxref}\n%%EOF\n`,
    "latin1",
  );
};

const compareLazy = Effect.fn(function* (
  input: Uint8Array,
  strategy: PdfCoreLazyStats["strategy"] = "lazy",
) {
  const core = yield* PdfCore;
  const doc = yield* core.openLazy(pdfCoreBytesSource(input));
  for (const pageIndexes of [[0], [0, 0], []]) {
    const plain = { pageIndexes };
    const markdown = { pageIndexes, format: "markdown" } satisfies Parameters<typeof doc.text>[0];
    expect(yield* doc.text(plain)).toStrictEqual(yield* core.text(input, plain));
    expect(yield* doc.text(markdown)).toStrictEqual(yield* core.text(input, markdown));
    expect(yield* doc.tables(plain)).toStrictEqual(yield* core.tables(input, plain));
    expect(yield* doc.renderPages(plain)).toStrictEqual(yield* core.renderPages(input, plain));
  }
  expect((yield* doc.stats).strategy).toBe(strategy);
});

layer(testLayer)("PdfCore encrypted PDFs", (it) => {
  const plain = pdf(Buffer.from(contents), "(https://example.test)");
  const options = { text: true, links: true };

  for (const [name, vector] of Object.entries(vectors)) {
    if (name === "locked") continue;
    it.effect(`reads and merges ${name} with an empty user password`, () =>
      Effect.gen(function* () {
        const core = yield* PdfCore;
        const input = fixture(vector);
        yield* Effect.scoped(compareLazy(input));
        const expected = yield* core.inspect(plain, options);
        expect(expected.links[0]?.uri).toBe("https://example.test");
        expect(yield* core.inspect(input, options)).toEqual(expected);
        expect(yield* core.text(input)).toEqual(yield* core.text(plain));
        const tables = yield* core.tables(plain);
        expect(tables[0]?.cells.map((cell) => cell.text)).toEqual(["Item", "Price", "Book", "10"]);
        expect(yield* core.tables(input)).toEqual(tables);
        expect(yield* core.renderPages(input)).toEqual(yield* core.renderPages(plain));
        const info = yield* core.document(input, { annotationPages: [0] });
        expect(info.annotations[0]?.uri).toBe("https://example.test");
        const merged = yield* core.merge([{ pdf: input, pageIndexes: [0] }]);
        expect(Buffer.from(merged).includes("/Encrypt")).toBe(false);
        expect(yield* core.inspect(merged, options)).toEqual(expected);
      }),
    );
  }

  it.effect("extracts lazily from an encrypted object stream", () =>
    Effect.scoped(compareLazy(encryptedObjectStreamPdf())),
  );

  it.effect("reads both legacy version and revision combinations", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const v2r2 = vectors.r2;
      const input = fixture({ ...v2r2, dictionary: v2r2.dictionary.replace("/V 1", "/V 2") });
      yield* Effect.scoped(compareLazy(input));
      expect(yield* core.inspect(input, options)).toEqual(yield* core.inspect(plain, options));
      const v1r3 = pdf(
        Buffer.from(
          "70acb5db8efca1750e1733017bd83ec5efbeb71f4a779b94b84782327a9f8a0b46af9e",
          "hex",
        ),
        "<dd1fdb0e451e3a10d58da4e127696658157854ba>",
        "<< /Filter /Standard /V 1 /R 3 /P -4 /O <61840a4e66456bd408feb9a45fc05fce6d8f57574f1350bf0362c1836240898c> /U <7d96333c226e3ca7101c067ccaa2cc4000000000000000000000000000000000> >>",
        "",
      );
      yield* Effect.scoped(compareLazy(v1r3));
      const expected = pdf(
        Buffer.from("BT /F1 12 Tf 30 147 Td (Item) Tj ET"),
        "(https://example.test)",
      );
      expect(yield* core.inspect(v1r3, options)).toEqual(yield* core.inspect(expected, options));
    }),
  );

  it.effect("accepts unsigned permissions and rejects values outside 32 bits", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const vector = vectors.r2;
      const withPermissions = (flags: number) =>
        fixture({ ...vector, dictionary: vector.dictionary.replace("/P -4", `/P ${flags}`) });
      yield* Effect.scoped(compareLazy(withPermissions(4294967292)));
      expect(yield* core.inspect(withPermissions(4294967292), options)).toEqual(
        yield* core.inspect(plain, options),
      );
      for (const flags of [-2147483649, 4294967296]) {
        const failure = yield* Effect.flip(core.inspect(withPermissions(flags), options));
        expect(failure.code).toBe(PdfCoreErrorCodeValue.encryptedPdf);
      }
    }),
  );

  it.effect("derives the V4 key length from bytes, bits, or the default", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const vector = vectors.r4aes;
      const expected = yield* core.inspect(plain, options);
      for (const filterLength of [" /Length 16", " /Length 128", ""]) {
        const dictionary = vector.dictionary
          .replace(" /Length 128", "")
          .replace(" /Length 16", filterLength);
        const input = fixture({ ...vector, dictionary });
        yield* Effect.scoped(compareLazy(input));
        expect(yield* core.inspect(input, options)).toEqual(expected);
      }
    }),
  );

  it.effect("reads R6 password entries padded out to 127 bytes", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const vector = vectors.r6;
      const dictionary = vector.dictionary.replaceAll(
        /(\/[OU] <[\da-f]{96})>/g,
        (_, entry: string) => `${entry}${"00".repeat(79)}>`,
      );
      const input = fixture({ ...vector, dictionary });
      yield* Effect.scoped(compareLazy(input));
      expect(yield* core.inspect(input, options)).toEqual(yield* core.inspect(plain, options));
    }),
  );

  it.effect("reads a clear xref stream and decrypts its R5 object stream once", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const input = encryptedObjectStreamPdf();
      const expected = yield* core.inspect(plain, options);
      expect(yield* core.inspect(input, options)).toEqual(expected);
      const merged = yield* core.merge([{ pdf: input }]);
      expect(yield* core.inspect(merged, options)).toEqual(expected);
    }),
  );

  it.effect("rebuilds an xref table missing its encryption entry", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const vector = vectors.r4aes;
      const objects = pageObjects(
        Buffer.from(vector.content, "hex"),
        vector.uri,
        " /Filter /FlateDecode",
      );
      const expected = yield* core.inspect(plain, options);
      const input = xrefTablePdf([...objects, vector.dictionary], encryptedTrailer, 7);
      yield* Effect.scoped(compareLazy(input, "fallback"));
      expect(yield* core.inspect(input, options)).toEqual(expected);
      const failure = yield* Effect.flip(
        core.inspect(xrefTablePdf(objects, encryptedTrailer), options),
      );
      expect(failure.code).toBe(PdfCoreErrorCodeValue.encryptedPdf);
    }),
  );

  it.effect("preserves clear metadata when EncryptMetadata is false", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const vector = vectors.r4rc4;
      const objects = pageObjects(
        Buffer.from(vector.content, "hex"),
        vector.uri,
        " /Filter /FlateDecode",
      );
      objects[0] = "<< /Type /Catalog /Pages 2 0 R /Metadata 8 0 R >>";
      const metadata = "<metadata>Clear text</metadata>";
      const input = xrefTablePdf(
        [
          ...objects,
          vector.dictionary,
          stream(Buffer.from(metadata), " /Type /Metadata /Subtype /XML"),
        ],
        encryptedTrailer,
      );
      yield* Effect.scoped(compareLazy(input));
      expect(yield* core.inspect(input, options)).toEqual(yield* core.inspect(plain, options));
      const rewritten = yield* core.edit(input, [], { mode: "rewrite" });
      expect(Buffer.from(rewritten).includes(metadata)).toBe(true);
    }),
  );

  it.effect("keeps the bytes of an explicit Identity stream and removes the Crypt filter", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const vector = vectors.r4rc4;
      const input = pdf(
        deflateSync(contents),
        vector.uri,
        vector.dictionary,
        " /Filter [/Crypt /FlateDecode] /DecodeParms [<< /Name /Identity >> null]",
      );
      yield* Effect.scoped(compareLazy(input));
      const expected = yield* core.inspect(plain, options);
      expect(yield* core.inspect(input, options)).toEqual(expected);
      const merged = yield* core.merge([{ pdf: input }]);
      expect(Buffer.from(merged).includes("/Crypt")).toBe(false);
      expect(yield* core.inspect(merged, options)).toEqual(expected);
    }),
  );

  it.effect("keeps empty AES strings and rejects malformed strings and invalid padding", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const badPadding = Buffer.from("Invalid padding!");
      const objects = pageObjects(
        aes256(deflateSync(contents)),
        `<${aes256(Buffer.from("https://example.test")).toString("hex")}>`,
        " /Filter /FlateDecode",
      );
      objects[0] = "<< /Type /Catalog /Pages 2 0 R /Lang () /Metadata 8 0 R >>";
      const encrypted = (data: Buffer, entries = "") =>
        xrefTablePdf(
          [...objects, r5Dictionary, stream(data, ` /Type /Metadata /Subtype /XML${entries}`)],
          encryptedTrailer,
        );
      const input = encrypted(aes256(badPadding));
      yield* Effect.scoped(compareLazy(input));
      expect(yield* core.inspect(input, options)).toEqual(yield* core.inspect(plain, options));
      const rewritten = Buffer.from(yield* core.edit(input, [], { mode: "rewrite" }));
      expect(rewritten.includes("/Lang ()")).toBe(true);
      expect(rewritten.includes(badPadding)).toBe(true);
      for (const malformed of [
        encrypted(aes256(badPadding), " /Malformed (short)"),
        encrypted(aes256(badPadding, false)),
      ]) {
        const error = yield* Effect.flip(core.edit(malformed, [], { mode: "rewrite" }));
        expect(error.code).toBe(PdfCoreErrorCodeValue.encryptedPdf);
      }
    }),
  );

  it.effect("leaves signature Contents untouched when rewriting an encrypted PDF", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const input = readFileSync(
        new URL("../../../../crates/pdf/tests/fixtures/pdf/encryption/signed.pdf", import.meta.url),
      );
      const report = yield* core.signatures(input, "dictionaries");
      expect(report.failure).toBeUndefined();
      const signature = report.dictionaries[0];
      const span = signature?.contents;
      if (span === undefined) return yield* Effect.die("Missing signature contents in fixture");
      expect(signature?.unsignedPlaceholder).toBe(false);
      const contentsToken = input.toString("ascii", span.valueStart, span.valueEnd);
      expect(contentsToken.startsWith("<30")).toBe(true);
      const refused = yield* Effect.flip(core.edit(input, []));
      expect(refused.code).toBe(PdfCoreErrorCodeValue.signedPdf);
      const rewritten = Buffer.from(
        yield* core.edit(input, [], { mode: "rewrite", invalidateSignatures: true }),
      );
      expect(rewritten.includes(`/Contents ${contentsToken}`)).toBe(true);
      expect(rewritten.includes("/Encrypt")).toBe(false);
    }),
  );

  it.effect("removes an explicit crypt filter when merging its decrypted stream", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const vector = vectors.r4aes;
      const input = pdf(
        Buffer.from(vector.content, "hex"),
        vector.uri,
        vector.dictionary,
        " /Filter [/Crypt /FlateDecode] /DecodeParms [<< /Name /StdCF >> null]",
      );
      yield* Effect.scoped(compareLazy(input));
      const expected = yield* core.text(plain);
      expect(yield* core.text(input)).toEqual(expected);
      const merged = yield* core.merge([{ pdf: input }]);
      expect(yield* core.text(merged)).toEqual(expected);
      expect(Buffer.from(merged).includes("/Crypt")).toBe(false);
    }),
  );

  it.effect("keeps decrypting after rejected and interrupted password attempts", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const locked = fixture(vectors.locked);
      const open = fixture(vectors.r6);
      const expected = yield* core.decryptPdf(open, Redacted.make(""));
      yield* Effect.forEach(
        Array.from({ length: 32 }, (_, attempt) => attempt),
        (attempt) =>
          Effect.gen(function* () {
            const failed = yield* Effect.flip(
              core.decryptPdf(locked, Redacted.make(`wrong-${attempt}`)),
            );
            expect(failed.code).toBe(PdfCoreErrorCodeValue.encryptedPdf);
            const pending = yield* Effect.forkChild(core.decryptPdf(open, Redacted.make("")));
            yield* Effect.yieldNow;
            yield* Fiber.interrupt(pending);
          }),
        { discard: true },
      );
      expect(yield* core.decryptPdf(open, Redacted.make(""))).toEqual(expected);
    }),
  );

  it.effect("keeps nonempty user passwords behind the typed encryption error", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const input = fixture(vectors.locked);
      const lazyFailure = yield* Effect.scoped(
        Effect.gen(function* () {
          const doc = yield* core.openLazy(pdfCoreBytesSource(input));
          return yield* Effect.flip(doc.text({ pageIndexes: [0] }));
        }),
      );
      expect(lazyFailure.code).toBe(PdfCoreErrorCodeValue.encryptedPdf);
      const failed = yield* Effect.flip(core.inspect(input, options));
      expect(failed.code).toBe(PdfCoreErrorCodeValue.encryptedPdf);
    }),
  );

  it.effect("rewrites an encrypted input for its first signature", () =>
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const input = fixture(vectors.r6);
      const result = yield* core.edit(input, [
        {
          op: "signature",
          ref: { number: 8, generation: 0 },
          contentsLength: 64,
          entries: "<< /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached >>",
        },
        {
          op: "append",
          target: { base: { kind: "page", pageIndex: 0 } },
          key: "Annots",
          value: "9 0 R",
        },
        {
          op: "setObject",
          ref: { number: 9, generation: 0 },
          value:
            "<< /Type /Annot /Subtype /Widget /FT /Sig /Rect [0 0 0 0] /V 8 0 R /T (Sig1) /P 3 0 R >>",
        },
        {
          op: "set",
          target: { base: { kind: "catalog" } },
          key: "AcroForm",
          value: "<< /Fields [9 0 R] /SigFlags 3 >>",
        },
      ]);
      expect(Buffer.from(result).includes("/Encrypt")).toBe(false);
      const report = yield* core.signatures(result, "dictionaries");
      expect(report.failure).toBeUndefined();
      expect(report.dictionaries[0]?.unsignedPlaceholder).toBe(true);
      expect(yield* core.text(result)).toEqual(yield* core.text(plain));
      const error = yield* Effect.flip(core.edit(input, [], { mode: "incremental" }));
      expect(error.code).toBe(PdfCoreErrorCodeValue.encryptedPdf);
    }),
  );
});
