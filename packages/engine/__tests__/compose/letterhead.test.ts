import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { expect, layer } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Box,
  compose,
  Document,
  Page,
  PageNumber,
  Paragraph,
  Rect,
  Span,
  Stack,
  Text,
  TotalPages,
} from "../../dist/compose.js";
import {
  contractTemplate,
  evidenceReportTemplate,
  receiptTemplate,
  sampleEvidence,
} from "../../dist/templates.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { walk } from "./letterhead-fixtures.js";

const testLayer = Layer.merge(composeFileLayer, pdfCoreFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);

const stable = {
  contract: {
    bytes: 40654,
    sha256: "6cca41f024c8ee25ab1e22c3a49ff2874f2870b15a1abdf138ac7129d2bd1c85",
  },
  report: {
    bytes: 38660,
    sha256: "dedbd5dfa33a06ae5f9277963860f728d929cc69723d9d97c05c3752412826b1",
  },
  receipt: {
    bytes: 37419,
    sha256: "deab5fbd4f5dfde8e2abc8625f263b82dd0a8e3183946d8f1e46259ff5f49279",
  },
};

const letterhead = Document(
  Page(
    [
      Paragraph([
        Span("Cláusula sublinhada que quebra de linha no papel timbrado. ".repeat(4), {
          textDecoration: "underline",
        }),
        Span("trecho riscado", { color: "muted", textDecoration: "lineThrough" }),
      ]),
      Paragraph("A carta segue na página seguinte com o mesmo protocolo. ".repeat(90)),
    ],
    {
      margins: 48,
      background: Stack([Rect({ background: "accent", height: 18 })], { height: "100%" }),
      header: Text("Continuação", { color: "muted", fontSize: 10 }),
      footer: Text([PageNumber(), " / ", TotalPages()], { color: "muted", fontSize: 9 }),
      firstPage: {
        margins: [108, 48, 56, 48],
        background: Stack(
          [
            Rect({ background: "accent", height: 88 }),
            Box([Text("MINUTA", { color: "#9bb0ac", fontSize: 64, rotate: -28 })], {
              align: "center",
              grow: 1,
              justify: "center",
            }),
          ],
          { height: "100%" },
        ),
        header: Stack([
          Text("PAPEL TIMBRADO", {
            color: "white",
            fontSize: 22,
            fontWeight: 700,
            textDecoration: "underline",
          }),
          Text(
            [Span("Protocolo ", { color: "muted", textDecoration: "lineThrough" }), Span("AT-16")],
            { fontSize: 11 },
          ),
        ]),
        footer: Text([PageNumber(), " / ", TotalPages()], { color: "muted", fontSize: 9 }),
      },
    },
  ),
);

layer(testLayer)((it) => {
  it.effect("keeps existing templates byte-identical when letterhead fields are unused", () =>
    Effect.gen(function* () {
      const contract = yield* compose(contractTemplate());
      const report = yield* compose(evidenceReportTemplate(sampleEvidence));
      const receipt = yield* compose(receiptTemplate());
      const samples = [
        { name: "contract", pdf: contract, known: stable.contract },
        { name: "report", pdf: report, known: stable.report },
        { name: "receipt", pdf: receipt, known: stable.receipt },
      ];
      for (const sample of samples) {
        expect(sample.pdf.byteLength, sample.name).toBe(sample.known.bytes);
        expect(createHash("sha256").update(sample.pdf).digest("hex"), sample.name).toBe(
          sample.known.sha256,
        );
      }
    }),
  );

  it.effect("paints a letterhead behind the text and switches the continuation page", () =>
    Effect.gen(function* () {
      const pdf = yield* compose(letterhead, {
        theme: { accent: "#0e4d42", fontFamily: "Plex Sans", ink: "#142127" },
      });
      const core = yield* PdfCore;
      const inspection = yield* core.inspect(pdf, { text: true, runs: false, links: false });
      expect(inspection.pages.length).toBeGreaterThan(1);
      expect(inspection.text[0]?.text).toContain("PAPEL TIMBRADO");
      expect(inspection.text[0]?.text).toContain("MINUTA");
      expect(inspection.text[1]?.text).toContain("Continuação");
      expect(inspection.text[1]?.text).not.toContain("PAPEL TIMBRADO");
      const rendered = yield* core.renderPages(pdf, { scale: 1 });
      expect(rendered).toHaveLength(inspection.pages.length);
      const opening = walk(rendered[0]?.ops ?? new Uint8Array());
      const continuation = walk(rendered[1]?.ops ?? new Uint8Array());
      expect(opening.failed).toBe(false);
      expect(continuation.failed).toBe(false);
      expect(opening.fills[0]).toEqual([14, 77, 66, 255]);
      expect(opening.textAt).toBeGreaterThan(0);
      expect(opening.rotated).toBe(true);
      expect(opening.thin.length).toBeGreaterThan(1);
      expect(continuation.fills[0]).toEqual([14, 77, 66, 255]);
      expect(continuation.thin.length).toBe(0);
      const qpdf = spawnSync("qpdf", ["--version"], { encoding: "utf8" });
      if (qpdf.status !== 0) {
        console.info("qpdf is not installed; skipping qpdf --check for the letterhead");
        return;
      }
      const directory = yield* Effect.acquireRelease(
        Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-letterhead-"))),
        (path) => Effect.promise(() => rm(path, { recursive: true })),
      );
      const file = join(directory, "letterhead.pdf");
      yield* Effect.promise(() => writeFile(file, pdf));
      const check = spawnSync("qpdf", ["--check", file], { encoding: "utf8" });
      expect(check.status, check.stdout + check.stderr).toBe(0);
    }),
  );

  it.effect("paints lines that differ only by decoration or theme color", () =>
    Effect.gen(function* () {
      const pdf = yield* compose(
        Document(
          Page([
            Text("Protocolo", { color: "ink" }),
            Text("Protocolo", { color: "ink", textDecoration: "underline" }),
            Text("Protocolo", { color: "accent" }),
          ]),
        ),
        { theme: { accent: "#0e4d42", ink: "#142127" } },
      );
      const core = yield* PdfCore;
      const rendered = yield* core.renderPages(pdf, { scale: 1 });
      const page = walk(rendered[0]?.ops ?? new Uint8Array());
      expect(page.failed).toBe(false);
      expect(page.colors).toContainEqual([20, 33, 39, 255]);
      expect(page.colors).toContainEqual([14, 77, 66, 255]);
      expect(page.thin).toHaveLength(1);
    }),
  );
});
