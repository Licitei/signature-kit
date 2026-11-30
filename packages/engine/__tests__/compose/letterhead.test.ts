import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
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

const layer = Layer.merge(composeFileLayer, pdfCoreFileLayer).pipe(
  Layer.provide(NodeServices.layer),
);

const stable = {
  contract: {
    bytes: 40631,
    sha256: "0f911329ca89dd92f37de33630b99fd2dbee569339444e143fa032450e70310b",
  },
  report: {
    bytes: 38637,
    sha256: "e31cedb0b690615a9ad2eb1828af458411ae71a04bd1396e3ff578096d426ca9",
  },
  receipt: {
    bytes: 37396,
    sha256: "8faceb104ea54c1451fd0441efe6160b76a28d67fdc614792498808b1b9fe037",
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

const VERB_COORDS = [2, 2, 6, 0, 4];

const walk = (ops: Uint8Array) => {
  const view = new DataView(ops.buffer, ops.byteOffset, ops.byteLength);
  let offset = 0;
  let failed = false;
  const claim = (length: number) => {
    const at = offset;
    if (failed || at + length > ops.byteLength) {
      failed = true;
      offset = ops.byteLength;
      return undefined;
    }
    offset = at + length;
    return at;
  };
  const u8 = () => {
    const at = claim(1);
    return at === undefined ? 0 : view.getUint8(at);
  };
  const u32 = () => {
    const at = claim(4);
    return at === undefined ? 0 : view.getUint32(at, true);
  };
  const f32 = () => {
    const at = claim(4);
    return at === undefined ? 0 : view.getFloat32(at, true);
  };
  const colors: Array<readonly [number, number, number, number]> = [];
  const fills: Array<readonly [number, number, number, number]> = [];
  const thin: number[] = [];
  let textAt = -1;
  let rotated = false;
  let fillColor: readonly [number, number, number, number] = [0, 0, 0, 0];
  let path: { readonly width: number; readonly height: number } | undefined;
  while (offset < ops.byteLength && !failed) {
    const code = u8();
    switch (code) {
      case 1:
      case 2:
      case 6:
      case 18:
        break;
      case 5:
      case 7:
      case 11:
      case 12:
      case 15:
        claim(1);
        if (code === 5 && path !== undefined) {
          fills.push(fillColor);
          if (path.height > 0.2 && path.height < 4 && path.width > 20) thin.push(path.height);
        }
        break;
      case 8:
      case 9:
      case 10:
      case 13: {
        const at = claim(4);
        if (code === 8 && at !== undefined) {
          fillColor = [ops[at] ?? 0, ops[at + 1] ?? 0, ops[at + 2] ?? 0, ops[at + 3] ?? 0];
          colors.push(fillColor);
        }
        break;
      }
      case 3: {
        const matrix = [f32(), f32(), f32(), f32(), f32(), f32()];
        if (Math.abs(matrix[1] ?? 0) > 0.05 || Math.abs(matrix[2] ?? 0) > 0.05) rotated = true;
        break;
      }
      case 4: {
        const verbCount = u32();
        const verbsAt = claim(verbCount);
        const coordCount = u32();
        const coordsAt = claim(coordCount * 4);
        if (verbsAt === undefined || coordsAt === undefined) break;
        let minX = Number.POSITIVE_INFINITY;
        let minY = Number.POSITIVE_INFINITY;
        let maxX = Number.NEGATIVE_INFINITY;
        let maxY = Number.NEGATIVE_INFINITY;
        let cursor = coordsAt;
        for (let index = 0; index < verbCount; index += 1) {
          const needed = VERB_COORDS[view.getUint8(verbsAt + index)] ?? 0;
          for (let pair = 0; pair < needed; pair += 2) {
            const x = view.getFloat32(cursor + pair * 4, true);
            const y = view.getFloat32(cursor + (pair + 1) * 4, true);
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x);
            maxY = Math.max(maxY, y);
          }
          cursor += needed * 4;
        }
        path = { width: maxX - minX, height: maxY - minY };
        break;
      }
      case 16:
        u32();
        {
          const verbCount = u32();
          claim(verbCount);
          claim(u32() * 4);
        }
        break;
      case 17:
        claim(1 + 4 + 24);
        if (textAt < 0) textAt = offset;
        break;
      case 14:
        claim(u32() * 4 + 4);
        break;
      case 19: {
        if (textAt < 0) textAt = offset;
        claim(1 + 24 + 4);
        claim(u32());
        break;
      }
      case 20:
        claim(1 + 1 + 4 * 6 + 3 + 1);
        break;
      case 21: {
        claim(1 + 4 * 6);
        const count = u32();
        claim(count * 8);
        break;
      }
      case 22:
      case 23: {
        claim(1 + 4 * 6 + 24);
        const count = u32();
        claim(count * 8);
        break;
      }
      default:
        failed = true;
    }
  }
  return { colors, failed, fills, rotated, textAt, thin };
};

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
  }).pipe(Effect.provide(layer)),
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
  }).pipe(Effect.provide(layer)),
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
  }).pipe(Effect.provide(layer)),
);
