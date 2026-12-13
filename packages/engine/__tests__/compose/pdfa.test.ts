import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Digest } from "effect/crypto";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compose,
  ComposeRuntime,
  Document,
  InlineLink,
  Page,
  Paragraph,
  SignatureField,
  Stack,
} from "../../dist/compose.js";
import type { ComposeOptions } from "../../dist/compose.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { encodeComposition } from "../../src/composition/encode.js";

const testLayer = Layer.merge(composeFileLayer, pdfCoreFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);

const nfe = new TextEncoder().encode(
  '<?xml version="1.0" encoding="UTF-8"?><nfeProc versao="4.00"><NFe><infNFe Id="NFe35261212345678000190550010000001231000001234"/></NFe></nfeProc>',
);
const document = Document(
  Page([
    Stack([
      Paragraph("DANFE — Documento Auxiliar da Nota Fiscal Eletrônica nº 123."),
      Paragraph([
        "Consulte em ",
        InlineLink("nfe.fazenda.gov.br", "https://www.nfe.fazenda.gov.br/portal"),
      ]),
      SignatureField("emitente", { width: 180 }),
    ]),
  ]),
);
const options: ComposeOptions = {
  conformance: "pdfa-3b",
  metadata: {
    title: "DANFE <123> & XML",
    author: "Licitei Comércio Ltda",
    subject: "Nota fiscal eletrônica",
    keywords: ["danfe", "nf-e"],
    language: "pt-BR",
    createdAt: "D:20261213093015Z",
  },
  attachments: [
    { name: "nfe.xml", bytes: nfe, mediaType: "application/xml", relationship: "Data" },
    {
      name: "leia-me.txt",
      bytes: new TextEncoder().encode("Arquivo anexo"),
      mediaType: "text/plain",
    },
  ],
};

const latin1 = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);
const stream = (pdf: Uint8Array, dictionary: RegExp) => {
  const text = latin1(pdf);
  const match = dictionary.exec(text);
  if (match === null) return expect.fail(`missing stream ${dictionary}`);
  const length = Number(/\/Length (\d+)/.exec(match[0])?.[1]);
  const start = match.index + match[0].length;
  return { number: Number(match[1]), bytes: pdf.subarray(start, start + length) };
};
const word = (bytes: Uint8Array, offset: number) =>
  new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
const tools = ["qpdf", "pdfinfo", "pdfdetach"].every(
  (name) => spawnSync(name, [name === "qpdf" ? "--version" : "-v"]).status === 0,
);
const run = (name: string, args: ReadonlyArray<string>) =>
  Effect.sync(() => {
    const result = spawnSync(name, args, { encoding: "utf8", timeout: 20_000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  });

layer(testLayer)("PDF/A-3b composition", (it) => {
  it.effect("writes the PDF/A-3b catalog, ICC output intent, XMP, trailer ID and AF files", () =>
    Effect.gen(function* () {
      const pdf = yield* compose(document, options);
      expect(yield* compose(document, options)).toEqual(pdf);
      const text = latin1(pdf);
      expect(text.startsWith("%PDF-1.7\n%")).toBe(true);
      expect([...pdf.subarray(10, 14)].every((byte) => byte > 127)).toBe(true);
      const intent = /\/OutputIntents \[(\d+) 0 R\]/.exec(text);
      expect(intent).not.toBeNull();
      const intentObject = new RegExp(
        `\\n${intent?.[1]} 0 obj\\n<< /Type /OutputIntent /S /GTS_PDFA1 /OutputConditionIdentifier \\(sRGB IEC61966-2\\.1\\) /RegistryName \\(http://www\\.color\\.org\\) /Info \\(sRGB IEC61966-2\\.1\\) /DestOutputProfile (\\d+) 0 R >>`,
      ).exec(text);
      expect(intentObject).not.toBeNull();
      const profile = stream(pdf, /\n(\d+) 0 obj\n<< \/Length \d+ \/N 3 >>\nstream\n/);
      expect(profile.number).toBe(Number(intentObject?.[1]));
      expect(word(profile.bytes, 0)).toBe(profile.bytes.byteLength);
      expect(word(profile.bytes, 8)).toBe(0x02100000);
      expect(latin1(profile.bytes.subarray(12, 24))).toBe("mntrRGB XYZ ");
      expect(latin1(profile.bytes.subarray(36, 40))).toBe("acsp");
      const tags = word(profile.bytes, 128);
      const signatures = Array.from({ length: tags }, (_, index) => {
        const entry = 132 + index * 12;
        expect(word(profile.bytes, entry + 4) + word(profile.bytes, entry + 8)).toBeLessThanOrEqual(
          profile.bytes.byteLength,
        );
        return latin1(profile.bytes.subarray(entry, entry + 4));
      });
      expect(signatures.sort()).toEqual(
        ["bTRC", "bXYZ", "cprt", "desc", "gTRC", "gXYZ", "rTRC", "rXYZ", "wtpt"].sort(),
      );
      expect(text).not.toMatch(/\/Type \/Metadata \/Subtype \/XML \/Filter/);
      const packet = stream(
        pdf,
        /\n(\d+) 0 obj\n<< \/Length \d+ \/Type \/Metadata \/Subtype \/XML >>\nstream\n/,
      );
      expect(text).toContain(`/Metadata ${packet.number} 0 R`);
      const xmp = new TextDecoder().decode(packet.bytes);
      for (const field of [
        "<pdfaid:part>3</pdfaid:part>",
        "<pdfaid:conformance>B</pdfaid:conformance>",
        '<rdf:li xml:lang="x-default">DANFE &lt;123&gt; &amp; XML</rdf:li>',
        "<rdf:li>Licitei Comércio Ltda</rdf:li>",
        '<rdf:li xml:lang="x-default">Nota fiscal eletrônica</rdf:li>',
        "<pdf:Keywords>danfe, nf-e</pdf:Keywords>",
        "<pdf:Producer>SignatureKit</pdf:Producer>",
        "<xmp:CreatorTool>SignatureKit</xmp:CreatorTool>",
        "<xmp:CreateDate>2026-12-13T09:30:15Z</xmp:CreateDate>",
      ]) {
        expect(xmp).toContain(field);
      }
      const trailer = text.slice(text.lastIndexOf("trailer"));
      const identifier = /\/ID \[<([0-9A-F]{32})><([0-9A-F]{32})>\]/i.exec(trailer);
      expect(identifier?.[1]).toBe(identifier?.[2]);
      const associated = /\/AF \[((?:\d+ 0 R ?)+)\]/
        .exec(text)?.[1]
        ?.trim()
        .split(/ 0 R ?/);
      expect(associated?.filter((entry) => entry !== "")).toHaveLength(2);
      expect(text).toContain("/AFRelationship /Data");
      expect(text).toContain("/AFRelationship /Supplement");
      const stamp = Buffer.from("D:20261213093015Z", "latin1").toString("hex").toUpperCase();
      expect(text.split(`/ModDate <${stamp}>`)).toHaveLength(3);
      expect(text).toMatch(/\/Subtype \/Link \/F 4 /);
      expect(text).toMatch(/\/FT \/Sig \/F 4 .*\/AP << \/N \d+ 0 R >>/);
      const core = yield* PdfCore;
      const [page = ""] = yield* core.text(pdf);
      expect(page).toContain("DANFE — Documento Auxiliar da Nota Fiscal Eletrônica nº 123.");
      if (!tools) return;
      const folder = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-pdfa-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true })),
      );
      const file = join(folder, "danfe.pdf");
      yield* Effect.promise(() => writeFile(file, pdf));
      yield* run("qpdf", ["--check", file]);
      const info = yield* run("pdfinfo", [file]);
      expect(info).toMatch(/PDF version:\s+1\.7/);
      expect(info).toContain("DANFE <123> & XML");
      expect(yield* run("pdfinfo", ["-meta", file])).toContain("<pdfaid:part>3</pdfaid:part>");
      expect(yield* run("pdfdetach", ["-list", file])).toContain("nfe.xml");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "uses the epoch for undated attachments and rejects invalid calendar and XML data",
    () =>
      Effect.gen(function* () {
        const text = latin1(yield* compose(document, { ...options, metadata: {} }));
        const stamp = Buffer.from("D:19700101000000Z").toString("hex").toUpperCase();
        expect(text.split("/ModDate <" + stamp + ">")).toHaveLength(3);
        for (const createdAt of [
          "D:19000229000000Z",
          "D:20260230000000Z",
          "D:20260001000000Z",
          "D:20261301000000Z",
          "D:20260100000000Z",
          "D:20260101240000Z",
          "D:20260101006000Z",
          "D:20260101000060Z",
        ]) {
          expect(
            (yield* Effect.flip(compose(document, { ...options, metadata: { createdAt } }))).code,
          ).toBe("invalidDocument");
        }
        for (const value of ["\0", "\u000b", "\u000c", "\u001f", "\ufffe", "\uffff"]) {
          for (const metadata of [
            { title: value },
            { author: value },
            { subject: value },
            { keywords: [value] },
          ]) {
            expect((yield* Effect.flip(compose(document, { ...options, metadata }))).code).toBe(
              "invalidDocument",
            );
          }
        }
        expect(
          latin1(
            yield* compose(document, { ...options, metadata: { createdAt: "D:20000229235959Z" } }),
          ),
        ).toContain("2000-02-29T23:59:59Z");
      }),
  );

  it.effect("rejects invalid dates and XML characters on the direct WASM path", () =>
    Effect.gen(function* () {
      const runtime = yield* ComposeRuntime;
      const fonts = yield* runtime.fonts;
      for (const metadata of [
        { createdAt: "D:20260230000000Z" },
        { title: "\0" },
        { author: "\u000b" },
        { subject: "\ufffe" },
        { keywords: ["\uffff"] },
      ]) {
        const input = yield* encodeComposition(document, fonts, { ...options, metadata });
        expect((yield* Effect.flip(runtime.render(input))).code).toBe("composeFailed");
      }
    }),
  );

  it.effect("keeps plain compositions free of PDF/A structures", () =>
    Effect.gen(function* () {
      const { conformance: _conformance, ...plain } = options;
      const text = latin1(yield* compose(document, plain));
      expect(text).not.toContain("/OutputIntents");
      expect(text).not.toContain("/Type /Metadata");
      expect(text.slice(text.lastIndexOf("trailer"))).not.toContain("/ID");
      expect(text).toContain("/AFRelationship /Data");
      expect(text).toContain("/AFRelationship /Supplement");
    }),
  );

  it.effect("rejects a PDF/A-3b request on the base engine", () =>
    Effect.gen(function* () {
      const runtime = yield* ComposeRuntime;
      const input = yield* encodeComposition(document, yield* runtime.fonts, options);
      expect(input.full).toBe(true);
      const error = yield* Effect.flip(runtime.render({ ...input, art: false, full: false }));
      expect(error.code).toBe("composeFailed");
    }),
  );
});
