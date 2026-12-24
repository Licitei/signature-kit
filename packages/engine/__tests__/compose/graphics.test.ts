import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { describe, expect, it, layer } from "@effect/vitest";
import { Effect, Exit, Layer, Schema } from "effect";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Box, compose, Document, Page, Text } from "../../dist/compose.js";
import type { ComposeNode } from "../../dist/compose.js";
import {
  Barcode,
  Chart,
  ChartSpecSchema,
  formatDate,
  formatNumber,
  QrCode,
  Sparkline,
  SparklineSchema,
  Svg,
} from "../../dist/graphics.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { component, renderDocument } from "../../dist/pdf-ui.js";
import { companyLogo, GraphicsReport } from "./graphics-report.js";

const testLayer = composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto]));
const installed = (name: string, flag: string) => spawnSync(name, [flag]).status === 0;
const poppler =
  installed("qpdf", "--version") && installed("pdftotext", "-v") && installed("pdftoppm", "-v");
const zbar = installed("zbarimg", "--version");

const run = (name: string, args: readonly string[]) => {
  const result = spawnSync(name, args, { encoding: "utf8", timeout: 60000 });
  expect(result.error).toBeUndefined();
  return result;
};

const directory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-graphics-"))),
  (path) => Effect.promise(() => rm(path, { recursive: true })),
);

const save = (pdf: Uint8Array) =>
  Effect.gen(function* () {
    const folder = yield* directory;
    const file = join(folder, "document.pdf");
    yield* Effect.promise(() => writeFile(file, pdf));
    return { folder, file };
  });

describe("pt-BR formatting", () => {
  it("formats currency, percentages, compact values and dates", () => {
    expect(formatNumber(1234.5, { style: "currency" })).toBe("R$ 1.234,50");
    expect(formatNumber(0.236, { style: "percent", fractionDigits: 1 })).toBe("23,6%");
    expect(formatNumber(18_420_000, { style: "compact" })).toBe("18,4 mi");
    expect(formatNumber(4.2, { fractionDigits: 1, suffix: " dias" })).toBe("4,2 dias");
    expect(formatDate("2026-12-07")).toBe("07/12/2026");
  });
});

describe("chart specs", () => {
  it("rejects specs outside the schema", () => {
    const decode = Schema.decodeUnknownExit(ChartSpecSchema);
    expect(Exit.isFailure(decode({ type: "bar", categories: [], series: [] }))).toBe(true);
    expect(
      Exit.isSuccess(decode({ type: "pie", slices: [{ label: "A", value: 1 }], title: "Ok" })),
    ).toBe(true);
  });

  it("keeps palette colors in sparklines and rejects malformed ones up front", () => {
    const decode = Schema.decodeUnknownExit(SparklineSchema);
    const values = [1, 3, 2];
    for (const color of ["ink", "muted", "#0b6e4f"] satisfies ReadonlyArray<string>) {
      expect(Exit.isSuccess(decode({ values, color }))).toBe(true);
      expect(Sparkline({ values, color, area: true })).toMatchObject({
        marks: [{ fill: color }, { color }, { fill: color }],
      });
    }
    expect(Sparkline({ values })).toMatchObject({ marks: [{ color: "accent" }, {}] });
    for (const color of ["#fff", "red"])
      expect(Exit.isFailure(decode({ values, color }))).toBe(true);
  });

  it("starts multi-decade time axes inside the plot", () => {
    const chart = Chart({
      type: "line",
      x: { kind: "time", dates: ["2020-07-01", "2060-01-01", "2100-01-01"] },
      series: [{ name: "Saldo", values: [1, 2, 3] }],
    });
    const plots = (node: ComposeNode): ReadonlyArray<Extract<ComposeNode, { kind: "plot" }>> =>
      node.kind === "plot" ? [node] : "children" in node ? node.children.flatMap(plots) : [];
    const ticks = plots(chart).flatMap(({ bottom }) => bottom.ticks);
    expect(ticks.map(({ label }) => label)).toEqual([
      "2030",
      "2040",
      "2050",
      "2060",
      "2070",
      "2080",
      "2090",
      "2100",
    ]);
    for (const { position } of ticks) {
      expect(position).toBeGreaterThanOrEqual(0);
      expect(position).toBeLessThanOrEqual(1);
    }
  });

  it("lowers a bar chart to nice ticks and labelled marks", () => {
    const node = Chart({
      type: "bar",
      categories: ["A", "B", "C"],
      series: [{ name: "Total", values: [12, 37, 21] }],
    });
    const json = JSON.stringify(node);
    for (const tick of ["0", "10", "20", "30", "40"]) expect(json).toContain(`"label":"${tick}"`);
    expect(json).toContain('"placement":"cap"');
    expect(json.match(/"kind":"bar"/g)?.length).toBe(3);
  });
});

layer(testLayer)("graphics rendering", (it) => {
  it.effect.skipIf(!poppler)("renders the synthetic report with extractable labels", () =>
    Effect.gen(function* () {
      const document = yield* renderDocument(GraphicsReport, {});
      const pdf = yield* compose(document);
      expect(yield* compose(document)).toEqual(pdf);
      const { file } = yield* save(pdf);
      expect(run("qpdf", ["--check", file]).status).toBe(0);
      const text = run("pdftotext", ["-layout", file, "-"]).stdout;
      for (const label of [
        "Relatório de Licitações",
        "Licitações disputadas",
        "Concorrência",
        "Vencidas",
        "Resultado das disputas",
        "R$ 18,4 mi",
        "jan 2026",
        "Secretaria de Infraestrutura",
        "Verifique a autenticidade",
      ])
        expect(text).toContain(label);
    }),
  );

  it.effect.skipIf(!poppler)("paints a four-module white border over a dark QR surface", () =>
    Effect.gen(function* () {
      const qr = QrCode("SK", { color: "#000000", style: { width: 116 } });
      const page = Page([Box([qr], { background: "#000000" })], { size: [116, 116], margins: 0 });
      const { file } = yield* save(yield* compose(Document(page)));
      const image = spawnSync("pdftoppm", ["-r", "72", "-gray", "-singlefile", file]);
      expect(image.status).toBe(0);
      const pixels = image.stdout.subarray(-116 * 116);
      const ink = Array.from(pixels.keys()).filter((i) => (pixels[i] ?? 255) < 128);
      const x = ink.map((i) => i % 116);
      const y = ink.map((i) => Math.floor(i / 116));
      expect([Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)]).toEqual([
        16, 16, 99, 99,
      ]);
    }),
  );

  it.effect.skipIf(!poppler || !zbar)(
    "draws QR Code and barcodes an independent decoder reads",
    () =>
      Effect.gen(function* () {
        const url = "https://verifica.exemplo.com.br/v?id=ação-0148";
        const document = Document(
          Page([
            QrCode(url, { errorCorrection: "Q", style: { width: 150 } }),
            Text(" "),
            Barcode("RL2026-0148-9F2C", { height: 50, style: { width: 260 } }),
            Text(" "),
            Barcode("400638133393", { symbology: "ean13", height: 60, style: { width: 200 } }),
            Text(" "),
            Barcode("23793381286008301234567890123456789012345678", {
              symbology: "itf",
              height: 50,
              humanReadable: false,
              style: { width: 400 },
            }),
          ]),
        );
        const { folder, file } = yield* save(yield* compose(document));
        expect(run("pdftoppm", ["-r", "200", "-png", file, join(folder, "page")]).status).toBe(0);
        const [image] = (yield* Effect.promise(() => readdir(folder))).filter((name) =>
          name.endsWith(".png"),
        );
        const decoded = run("zbarimg", ["--raw", "-q", join(folder, image ?? "")]).stdout;
        expect(decoded).toContain(url);
        expect(decoded).toContain("RL2026-0148-9F2C");
        expect(decoded).toContain("4006381333931");
        expect(decoded).toContain("23793381286008301234567890123456789012345678");
      }),
  );

  it.effect("keeps SVG logos vector and rejects SVG text with a typed failure", () =>
    Effect.gen(function* () {
      const pdf = yield* compose(Document(Page([Svg(companyLogo, { width: 220 })])));
      const body = new TextDecoder("latin1").decode(pdf);
      expect(body).toContain("/PatternType 2");
      expect(body).toContain("/ShadingType 2");
      expect(body).not.toContain("/Subtype /Image");
      const failure = yield* compose(
        Document(Page([Svg('<svg viewBox="0 0 10 10"><text>oi</text></svg>')])),
      ).pipe(Effect.flip);
      expect(failure._tag).toBe("ComposeError");
      expect(failure.reason).toContain("SVG");
      for (const body of [
        '<mask id="m"><rect width="1" height="1"/></mask>',
        '<filter id="f"/>',
        '<pattern id="p"><rect width="1" height="1"/></pattern>',
        '<marker id="k"><path d="M0 0L1 1"/></marker>',
        '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>',
        "<script>alert(1)</script>",
      ]) {
        const rejected = yield* compose(
          Document(Page([Svg(`<svg viewBox="0 0 10 10">${body}</svg>`)])),
        ).pipe(Effect.flip);
        expect(rejected._tag).toBe("ComposeError");
        expect(rejected.reason).toContain("SVG");
      }
    }),
  );

  it.effect("lowers the pdf-ui svg and code elements to graphic nodes", () =>
    Effect.gen(function* () {
      const Badge = component({
        name: "Badge",
        props: Schema.Struct({}),
        model: Schema.Struct({}),
        message: Schema.Never,
      }).make({
        init: () => ({}),
        update: ($) => $.model,
        view: (h) =>
          h.document(
            h.page.children(
              h.svg.source(companyLogo).style({ width: 120 }),
              h.code.symbology("qr").data("SK-0148").errorCorrection("H").style({ width: 80 }),
            ),
          ),
      });
      const document = yield* renderDocument(Badge, {});
      const body = document.pages[0]?.body;
      expect(body?.kind === "view" ? body.children.map((node) => node.kind) : []).toEqual([
        "svg",
        "code",
      ]);
      const pdf = yield* compose(document);
      expect(new TextDecoder("latin1").decode(pdf)).toContain("/PatternType 2");
    }),
  );

  it.effect("rejects payloads a barcode cannot carry", () =>
    Effect.gen(function* () {
      const failure = yield* compose(
        Document(Page([Barcode("12345", { symbology: "ean13" })])),
      ).pipe(Effect.flip);
      expect(failure._tag).toBe("ComposeError");
      const odd = yield* compose(Document(Page([Barcode("123", { symbology: "itf" })]))).pipe(
        Effect.flip,
      );
      expect(odd._tag).toBe("ComposeError");
    }),
  );
});
