import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer, Result, Schema } from "effect";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Box, compose, Document, Page, Text } from "../../dist/compose.js";
import {
  Brand,
  brandTheme,
  contrastRatio,
  fitLogo,
  initials,
  LetterheadDesign,
  letterhead,
  letterheadDocument,
  textOn,
} from "../../dist/letterheads.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { brands, proposal, walk } from "./letterhead-fixtures.js";

const layer = Layer.merge(composeFileLayer, pdfCoreFileLayer).pipe(
  Layer.provide(NodeServices.layer),
);
const decodeBrand = Schema.decodeUnknownEffect(Brand);
const qpdf = spawnSync("qpdf", ["--version"]).status === 0;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const rgb = (hex: string) =>
  [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));

const frozen = {
  classic: "c3f788cea27f683f7c90cf1a766e977bc1fee943863c6a0720a97ff719279781",
  topBand: "7655ce90f59d0de3c1269db223f36bfe6eb3e5be273bc9542c9b467e3591d73e",
  sideStripe: "f59b485d79defa3002dc1e6546589c6b739ecc9f0a20ac0eb6dccde95fcb3311",
  minimal: "5969aaa9ebe814414c1b117cf8bdaa1f2473efd8596cc493f2ac8fb9965f30df",
  formal: "5aff4308aefeecaa9b2775e9c73a0aa531c2e2f06b76c991d49363c21fd4f0a9",
} satisfies Record<LetterheadDesign, string>;

describe("Brand", () => {
  it.effect("accepts numeric and alphanumeric CNPJs with valid check digits", () =>
    Effect.gen(function* () {
      for (const cnpj of ["11.222.333/0001-81", "12.ABC.345/01DE-35"]) {
        const brand = yield* decodeBrand({ ...brands.logo, cnpj });
        expect(brand.cnpj).toBe(cnpj);
      }
      for (const cnpj of [
        "11.222.333/0001-82",
        "11222333000181",
        "00.000.000/0000-00",
        "12.abc.345/01de-35",
      ]) {
        const result = yield* Effect.result(decodeBrand({ ...brands.logo, cnpj }));
        expect(Result.isFailure(result), cnpj).toBe(true);
      }
    }),
  );

  it("derives initials from significant words", () => {
    expect(initials("Horizonte Serviços de Manutenção Predial Ltda.")).toBe("HS");
    expect(initials("Nordeste Tecnologia em Saúde S.A.")).toBe("NT");
    expect(initials("Água Viva EIRELI")).toBe("ÁV");
    expect(initials("Ltda.")).toBe("LTDA".slice(0, 1));
  });

  it("fits a logo inside its box and keeps the aspect ratio", () => {
    const wide = fitLogo({ bytes: new Uint8Array(), width: 720, height: 200 }, 132, 40);
    expect(wide.width).toBeCloseTo(132);
    expect(wide.width / wide.height).toBeCloseTo(3.6);
    const tall = fitLogo({ bytes: new Uint8Array(), width: 200, height: 600 }, 132, 40);
    expect(tall.height).toBeCloseTo(40);
    expect(tall.width / tall.height).toBeCloseTo(1 / 3);
  });
});

describe("contrast", () => {
  it("measures WCAG contrast ratios", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(21);
    expect(contrastRatio("#ffffff", "#ffffff")).toBeCloseTo(1);
    expect(contrastRatio("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });

  it("keeps text on any brand band at AA contrast", () => {
    for (const fill of ["#0b1320", "#f6c445", "#777777", "#ff0000", "#00ff00", "#1f5f4a"]) {
      const on = textOn(fill, "#142127");
      expect(contrastRatio(on.strong, fill), fill).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(on.soft, fill), fill).toBeGreaterThanOrEqual(4.5);
    }
    expect(textOn("#0b1320", "#142127").strong).toBe("#ffffff");
    expect(textOn("#f6c445", "#142127").strong).toBe("#142127");
  });

  it.effect("maps brand colors to readable theme tokens", () =>
    Effect.gen(function* () {
      for (const sample of Object.values(brands)) {
        const theme = brandTheme(yield* decodeBrand(sample));
        for (const token of [theme.accent, theme.muted, theme.ink])
          expect(contrastRatio(token ?? "#ffffff", "#ffffff")).toBeGreaterThanOrEqual(4.5);
      }
    }),
  );
});

describe.each(LetterheadDesign.literals)("%s letterhead", (design) => {
  it.effect.each(Object.keys(brands).filter((key) => key in brands))(
    "composes a proposal for the %s brand",
    (variant) =>
      Effect.gen(function* () {
        const sample = Object.entries(brands).find(([key]) => key === variant)?.[1];
        if (sample === undefined) return yield* Effect.die("unknown brand variant");
        const brand = yield* decodeBrand(sample);
        const furniture = letterhead(design, brand);
        const document = letterheadDocument(furniture, proposal(2));
        const pdf = yield* compose(document, { theme: furniture.theme });
        expect(yield* compose(document, { theme: furniture.theme })).toEqual(pdf);
        const core = yield* PdfCore;
        const inspection = yield* core.inspect(pdf, { text: false, runs: false, links: false });
        const total = inspection.pages.length;
        expect(total).toBeGreaterThan(1);
        const pages = yield* core.text(pdf, { dropRunningHeaders: false });
        const [first = "", second = ""] = pages;
        const flat = (text: string) => text.replace(/\s+/g, " ");
        expect(flat(first)).toContain(brand.cnpj);
        expect(flat(second)).toContain(brand.cnpj);
        expect(flat(first)).toContain(`Página 1 de ${total}`);
        expect(flat(second)).toContain(`Página 2 de ${total}`);
        expect(flat(first)).toContain(flat(brand.tagline ?? ""));
        expect(flat(second)).not.toContain(flat(brand.tagline ?? ""));
        const rendered = yield* core.renderPages(pdf, { scale: 1 });
        const opening = walk(rendered[0]?.ops ?? new Uint8Array());
        const continuation = walk(rendered[1]?.ops ?? new Uint8Array());
        expect(opening.failed).toBe(false);
        expect(continuation.failed).toBe(false);
        expect(opening.shapes).not.toEqual(continuation.shapes);
        if (design === "topBand" || design === "sideStripe") {
          const [band] = opening.shapes;
          expect(band?.color).toEqual([...rgb(brand.colors.primary), 255]);
          expect(band?.at ?? Number.POSITIVE_INFINITY).toBeLessThan(opening.textAt);
          if (design === "topBand") expect(band?.width).toBeCloseTo(595.2756, 1);
          else expect(band?.height).toBeCloseTo(841.8898, 1);
        }
        if (design === "formal") {
          expect(opening.textAt).toBeGreaterThan(0);
          const watermark = brand.logo === undefined ? opening.strokeAt : opening.imageAt;
          expect(watermark).toBeGreaterThan(0);
          expect(watermark).toBeLessThan(opening.textAt);
          if (brand.logo !== undefined) expect(opening.rotated).toBe(true);
        }
        if (variant === "logo") expect(digest(pdf), design).toBe(frozen[design]);
        if (!qpdf) {
          console.info("qpdf is not installed; skipping qpdf --check");
          return;
        }
        const directory = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-letterheads-"))),
          (path) => Effect.promise(() => rm(path, { recursive: true })),
        );
        const file = join(directory, `${design}-${variant}.pdf`);
        yield* Effect.promise(() => writeFile(file, pdf));
        const check = spawnSync("qpdf", ["--check", file], { encoding: "utf8" });
        expect(check.status, check.stdout + check.stderr).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

it.effect("bleeds a box past the page margins with negative margins", () =>
  Effect.gen(function* () {
    const pdf = yield* compose(
      Document(
        Page([Text("Corpo")], {
          margins: [40, 56, 40, 56],
          header: Box([Text("Faixa", { color: "white" })], {
            background: "#123456",
            margin: [-40, -56, 12, -56],
            padding: [40, 56, 12, 56],
          }),
        }),
      ),
    );
    const core = yield* PdfCore;
    const [page] = yield* core.renderPages(pdf, { scale: 1 });
    const painted = walk(page?.ops ?? new Uint8Array());
    expect(painted.shapes[0]?.color).toEqual([18, 52, 86, 255]);
    expect(painted.shapes[0]?.width).toBeCloseTo(595.2756, 1);
    const text = yield* core.inspect(pdf, { text: true, runs: true, links: false });
    expect(text.text[0]?.text).toContain("Faixa");
  }).pipe(Effect.provide(layer)),
);
