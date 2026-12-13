import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";
import { Digest } from "effect/crypto";
import { TestClock } from "effect/testing";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyIndependently } from "../../../../tooling/testing/verify-pdf.ts";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  pdfEngineLayer,
  webCryptoLayer,
} from "../../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../../src/pdf-signatures.js";
import { compose, Document, Page, Text, PageBreak, RunningHead } from "../../dist/compose.js";
import { composeView } from "../../dist/pdf-ui.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { fontLibraryFileLayer } from "../../dist/wasm/fonts.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { codecsTestLayer } from "../fixtures/codecs.js";
import { Edital, typographyOptions } from "./typography-fixture.js";

const files = Layer.mergeAll(composeFileLayer, pdfCoreFileLayer, fontLibraryFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const signing = pdfSignaturesLayer.pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer))),
  Layer.provideMerge(
    composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto])),
  ),
);
const layer = Layer.mergeAll(
  files,
  signing,
  fontLibraryFileLayer.pipe(Layer.provide(NodeServices.layer)),
);
const tools = ["qpdf", "pdfinfo", "pdftotext", "pdffonts", "pdfdetach", "pdfsig"];
const available = tools.every(
  (name) => spawnSync(name, [name === "qpdf" ? "--version" : "-v"]).error === undefined,
);
const run = (name: string, args: string[]) =>
  Effect.sync(() => {
    const result = spawnSync(name, args, { encoding: "utf8", timeout: 20000 });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  });
const directory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-typography-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true })),
);
const words = (text: string) => text.replace(/\s+/g, " ");

it.effect.skipIf(!available)(
  "typesets a hyphenated, footnoted edital with outline, forms and an attachment",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const pdf = yield* composeView(Edital, {}, typographyOptions);
        const tmp = yield* directory;
        const file = join(tmp, "edital.pdf");
        yield* Effect.promise(() => writeFile(file, pdf));
        yield* run("qpdf", ["--check", file]);
        const info = yield* run("pdfinfo", [file]);
        expect(info).toContain("Edital do Pregão Eletrônico nº 12/2026");
        expect(info).toContain("Aquisição de mobiliário corporativo");
        expect(info).toMatch(/Keywords:\s+edital, pregão eletrônico/);
        expect(Number(/Pages:\s+(\d+)/.exec(info)?.[1])).toBeGreaterThanOrEqual(8);
        const outline = yield* run("pdfinfo", ["-dests", file]);
        expect(outline).toContain("habilitacao");
        const fonts = yield* run("pdffonts", [file]);
        for (const line of fonts
          .split("\n")
          .slice(2)
          .filter((row) => row.trim().length > 0))
          expect(line).toMatch(/yes\s+yes\s+yes/);
        const attachments = yield* run("pdfdetach", ["-list", file]);
        expect(attachments).toContain("planilha-de-precos.csv");
        const text = words(yield* run("pdftotext", [file, "-"]));
        expect(text).toContain("Sumário".toUpperCase());
        expect(text.indexOf("1. Preâmbulo")).toBeLessThan(
          text.indexOf("9. Das disposições gerais"),
        );
        expect(text).toContain("compras@prefeitura.example.gov.br");
        expect(text.replace(/\s+/g, "")).toContain("https://compras.example.gov.br/pregao-12-2026");
        expect(text).toContain("12.345.678/0001-90");
        const raw = yield* run("pdftotext", ["-raw", file, "-"]);
        expect(raw).not.toMatch(/\d-\n\d/);
        const core = yield* PdfCore;
        const fields = yield* core.signatureFields(pdf);
        expect(fields.fields.map(({ name }) => name).sort()).toEqual([
          "assinatura-contratada",
          "assinatura-contratante",
        ]);
      }),
    ).pipe(Effect.provide(layer)),
);

it.effect.skipIf(!available)("signs the composed edital in its empty signature field", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(new Date("2027-01-01T00:00:00Z").getTime());
    const pdf = yield* composeView(Edital, {}, typographyOptions);
    const documents = yield* Documents;
    const signatures = yield* PdfSignatures;
    const a1 = yield* A1Sessions;
    const pfx = yield* Effect.promise(() =>
      readFile(new URL("../../../../tooling/testing/fixtures/local/ecnpj.p12", import.meta.url)),
    );
    const session = yield* a1.open({
      pfx: Redacted.make(new Uint8Array(pfx)),
      password: Redacted.make("changeit"),
    });
    const source = yield* documents.open(pdf);
    const prepared = yield* signatures.prepare(source, {
      session,
      field: { kind: "existing", name: "assinatura-contratada" },
      appearance: { kind: "visible", lines: ["Carlos Eduardo Nogueira"] },
      policy: "icpBrasilAdRbV11",
    });
    const receipt = yield* signatures.confirm(prepared.preparationId);
    const signed = yield* documents.read(receipt.signedRevision);
    yield* verifyIndependently(signed, 1);
  }).pipe(Effect.provide(layer)),
);

it.effect("mirrors book margins and changes running heads after the opener", () =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const pdf = yield* compose(
      Document(
        Page(
          [
            { kind: "mark", style: {}, level: 1, id: "chapter", title: "Orbits" },
            Text("First"),
            PageBreak(),
            Text("Second"),
            PageBreak(),
            Text("Third"),
          ],
          {
            book: {
              inside: 72,
              outside: 28,
              binding: "left",
              suppressOpenerHeader: true,
              rectoHeader: Text(["Odd ", RunningHead()]),
              versoHeader: Text(["Even ", RunningHead()]),
            },
          },
        ),
      ),
    );
    const { text } = yield* core.inspect(pdf, { text: true, links: false, runs: true });
    expect(text).toHaveLength(3);
    expect(text[0]?.text).toBe("First");
    expect(text[1]?.text).toContain("Even Orbits");
    expect(text[2]?.text).toContain("Odd Orbits");
    expect(text.map((page) => page.rects[0])).toEqual([72, 28, 72]);
  }).pipe(Effect.provide(files)),
);

it.effect("uses the explicit first page bands and margins before book continuations", () =>
  Effect.gen(function* () {
    const core = yield* PdfCore;
    const pdf = yield* compose(
      Document(
        Page([Text("Opening"), PageBreak(), Text("Next")], {
          firstPage: { header: Text("Cover"), footer: Text("Private"), margins: [64, 60, 72, 96] },
          footer: Text("Regular"),
          book: {
            inside: 72,
            outside: 28,
            binding: "left",
            suppressOpenerHeader: true,
            versoHeader: Text("Even"),
          },
        }),
      ),
    );
    const { text } = yield* core.inspect(pdf, { text: true, links: false, runs: true });
    expect(text).toHaveLength(2);
    expect(text[0]?.text).toContain("Cover");
    expect(text[0]?.text).toContain("Private");
    expect(text[0]?.text).not.toContain("Regular");
    expect(text[1]?.text).toContain("Even");
    expect(text[1]?.text).toContain("Regular");
    expect(text.map((page) => page.rects[0])).toEqual([96, 28]);
  }).pipe(Effect.provide(files)),
);

it.effect("keeps the associated XML and name tree on rotation and merge", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const xml = "<invoice>42</invoice>";
      const source = yield* compose(Document(Page([Text("Invoice")])), {
        attachments: [
          {
            name: "invoice.xml",
            bytes: new TextEncoder().encode(xml),
            mediaType: "application/xml",
          },
        ],
      });
      const rotated = yield* core.transform(source, [
        { op: "rotate", degrees: 90, pages: [{ start: 0, end: 0 }] },
      ]);
      expect((yield* core.document(rotated)).pages[0]?.rotate).toBe(90);
      const merged = yield* core.merge([
        { pdf: rotated },
        { pdf: yield* core.create({ pages: [{ width: 200, height: 300 }] }) },
      ]);
      const conflict = yield* Effect.flip(core.merge([{ pdf: source }, { pdf: rotated }]));
      expect(conflict.code).toBe("pdfCore.UNSUPPORTED_FEATURE");
      const tmp = yield* directory;
      for (const bytes of [rotated, merged]) {
        const raw = new TextDecoder().decode(bytes);
        expect(raw).toContain("/AF ");
        expect(raw).toContain("/EmbeddedFiles");
        expect(raw).toContain("/Names");
        if (available) {
          const file = join(tmp, "invoice.pdf");
          const output = join(tmp, "invoice.xml");
          yield* Effect.promise(() => writeFile(file, bytes));
          yield* run("qpdf", ["--check", file]);
          yield* run("pdfdetach", ["-savefile", "invoice.xml", "-o", output, file]);
          expect(yield* Effect.promise(() => readFile(output, "utf8"))).toBe(xml);
        }
      }
    }),
  ).pipe(Effect.provide(files)),
);
