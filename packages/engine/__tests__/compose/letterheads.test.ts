import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { describe, expect, it, layer } from "@effect/vitest";
import { Effect, Layer, Result, Schema } from "effect";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Box, compose, Document, Page, PrintSafeSchema, Text } from "../../dist/compose.js";
import {
  Brand,
  brandHeading,
  brandPrimary,
  brandTheme,
  contactLinks,
  contrastRatio,
  fitLogo,
  formatCnpj,
  tryCnpj,
  initials,
  legalLine,
  textOn,
} from "../../dist/letterheads.js";
import {
  ArtDesign,
  Letterhead,
  LetterheadDesign,
  PhotoDesign,
} from "../../dist/pdf-letterheads.js";
import { component, composeView, renderDocument } from "../../dist/pdf-ui.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { pdfCoreFileLayer } from "../../dist/wasm/file.js";
import { fontLibraryFileLayer } from "../../dist/wasm/fonts.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { brands, proposal, walk } from "./letterhead-fixtures.js";

const testLayer = Layer.mergeAll(composeFileLayer, pdfCoreFileLayer, fontLibraryFileLayer).pipe(
  Layer.provide([NodeServices.layer, Digest.layerWebCrypto]),
);
const decodeBrand = Schema.decodeUnknownEffect(Brand);
const qpdf = spawnSync("qpdf", ["--version"]).status === 0;
const rgb = (hex: string) =>
  [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));

const Sample = component({
  name: "LetterheadSample",
  props: Schema.Struct({ design: LetterheadDesign, brand: Brand, pages: Schema.Finite }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.document(
      Letterhead(h, { design: h.props.design, brand: h.props.brand }).children(
        h.fragment.nodes(proposal(h.props.pages)),
      ),
    ),
});

describe("Brand", () => {
  it.effect("accepts numeric and alphanumeric CNPJs with valid check digits", () =>
    Effect.gen(function* () {
      for (const [input, cnpj] of [
        ["11.222.333/0001-81", "11.222.333/0001-81"],
        ["12.ABC.345/01DE-35", "12.ABC.345/01DE-35"],
        ["11222333000181", "11.222.333/0001-81"],
        ["12ABC34501DE35", "12.ABC.345/01DE-35"],
      ]) {
        const brand = yield* decodeBrand({ ...brands.logo, cnpj: input });
        expect(brand.cnpj).toBe(cnpj);
        expect(legalLine({ ...brands.logo, cnpj: input })).toContain(`CNPJ ${cnpj}`);
      }
      for (const cnpj of [
        "11.222.333/0001-82",
        "11222333000182",
        "00.000.000/0000-00",
        "00000000000000",
        "12.abc.345/01de-35",
        "1122233300018",
      ]) {
        const result = yield* Effect.result(decodeBrand({ ...brands.logo, cnpj }));
        expect(Result.isFailure(result), cnpj).toBe(true);
      }
    }),
  );

  it("formats and validates CNPJs without Effect", () => {
    expect(formatCnpj("11222333000181")).toBe("11.222.333/0001-81");
    expect(formatCnpj("12abc")).toBe("12abc");
    expect(tryCnpj(" 11222333000181 ")).toBe("11.222.333/0001-81");
    expect(tryCnpj("12.ABC.345/01DE-35")).toBe("12.ABC.345/01DE-35");
    expect(tryCnpj("11222333000182")).toBeUndefined();
    expect(tryCnpj("11.222333/0001-81")).toBeUndefined();
  });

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

describe("Brand defaults", () => {
  it.effect("accepts a brand with only a name and derives contact links", () =>
    Effect.gen(function* () {
      const bare = yield* decodeBrand({ name: "Ateliê Lume" });
      expect(brandPrimary(bare)).toMatch(/^#[0-9a-f]{6}$/);
      expect(legalLine(bare)).toBe("Ateliê Lume");
      expect(contactLinks(bare)).toEqual([]);
      expect(brandTheme(bare).fontFamily).toBeUndefined();
      const full = yield* decodeBrand(brands.logo);
      expect(contactLinks(full)).toEqual([
        { label: "+55 11 3456-7890", href: "tel:+551134567890" },
        { label: "licitacoes@axen.com.br", href: "mailto:licitacoes@axen.com.br" },
        { label: "www.axen.com.br", href: "https://www.axen.com.br" },
      ]);
      expect(
        contactLinks(yield* decodeBrand({ name: "X", contact: { site: "https://x.dev/" } })),
      ).toEqual([{ label: "x.dev", href: "https://x.dev/" }]);
      const typed = yield* decodeBrand(brands.dark);
      expect(brandTheme(typed).fontFamily).toBe("Geist");
      const custom = yield* decodeBrand({ name: "X", typography: { heading: "Comic" } });
      expect(brandHeading(custom)).toBe("Comic");
      const rejected = yield* Effect.result(
        decodeBrand({ name: "X", typography: { heading: "" } }),
      );
      expect(Result.isFailure(rejected)).toBe(true);
    }),
  );
});

layer(testLayer)((it) => {
  it.effect("uses the supplied display name without losing the legal imprint", () =>
    Effect.gen(function* () {
      const brand = yield* decodeBrand({ ...brands.logo, displayName: "Construtora Vale Azul" });
      const pdf = yield* composeView(
        Sample,
        { brand, design: "horizon", pages: 1 },
        { theme: brandTheme(brand) },
      );
      const [first = ""] = yield* (yield* PdfCore).text(pdf, { dropRunningHeaders: false });
      expect(first).toContain("Construtora Vale Azul");
      expect(first).toContain(brand.name);
      expect(first).toMatch(/01310[‑-]200/);
    }),
  );

  const artDesigns = new Set<LetterheadDesign>(ArtDesign.literals);
  const qpdfTargets = new Set<LetterheadDesign>(["classic", "stipple", "photo"]);
  const classic: LetterheadDesign = "classic";
  const targetedCases: ReadonlyArray<{
    readonly design: LetterheadDesign;
    readonly variant: string;
  }> = [
    ...LetterheadDesign.literals.map((design) => ({ design, variant: "logo" })),
    ...Object.keys(brands)
      .filter((variant) => variant !== "logo")
      .map((variant) => ({ design: classic, variant })),
    ...(["minimal", "sideStripe", "bitmap"] satisfies ReadonlyArray<LetterheadDesign>).map(
      (design) => ({ design, variant: "longName" }),
    ),
  ];

  it.effect.each(targetedCases)(
    "composes a proposal for the $design letterhead with the $variant brand",
    ({ design, variant }) =>
      Effect.gen(function* () {
        const sample = Object.entries(brands).find(([key]) => key === variant)?.[1];
        if (sample === undefined) return yield* Effect.die("unknown brand variant");
        const brand = yield* decodeBrand(sample);
        const options = { theme: brandTheme(brand) };
        const pdf = yield* composeView(Sample, { design, brand, pages: 2 }, options);
        if (design === "classic" && variant === "logo") {
          expect(yield* composeView(Sample, { design, brand, pages: 2 }, options)).toEqual(pdf);
        }
        if (variant === "logo" && artDesigns.has(design)) {
          expect(pdf.byteLength).toBeLessThan(150_000);
        }
        const core = yield* PdfCore;
        const inspection = yield* core.inspect(pdf, { text: false, runs: false, links: true });
        const total = inspection.pages.length;
        expect(total).toBeGreaterThan(1);
        const pages = yield* core.text(pdf, { dropRunningHeaders: false });
        const [first = "", second = ""] = pages;
        const flat = (text: string) => text.replace(/\s+/g, " ");
        const words = (text: string) =>
          new Set(
            text
              .toLocaleLowerCase("pt-BR")
              .split(/\s+/)
              .filter((word) => word.length > 0),
          );
        const squash = (text: string) => text.toLocaleLowerCase("pt-BR").replace(/\s+/g, "");
        const holds = (text: string, phrase: string) => {
          const present = words(text);
          return (
            [...words(phrase)].every((word) => present.has(word)) ||
            squash(text).includes(squash(phrase))
          );
        };
        for (const page of [first, second]) {
          expect(holds(page, brand.name), brand.name).toBe(true);
          if (brand.cnpj !== undefined) expect(flat(page)).toContain(brand.cnpj);
        }
        expect(flat(first)).toContain(`Página 1 de ${total}`);
        expect(flat(second)).toContain(`Página 2 de ${total}`);
        if (brand.tagline !== undefined) {
          expect(holds(first, brand.tagline), brand.tagline).toBe(true);
          expect(flat(second).toLocaleLowerCase("pt-BR")).not.toContain(
            flat(brand.tagline).toLocaleLowerCase("pt-BR"),
          );
        }
        const uris = new Set(inspection.links.map(({ uri }) => uri));
        for (const { href } of contactLinks(brand)) expect(uris.has(href), href).toBe(true);
        const rendered = yield* core.renderPages(pdf, { scale: 1 });
        const opening = walk(rendered[0]?.ops ?? new Uint8Array());
        const continuation = walk(rendered[1]?.ops ?? new Uint8Array());
        expect(opening.failed).toBe(false);
        expect(continuation.failed).toBe(false);
        expect(opening.shapes).not.toEqual(continuation.shapes);
        if (design === "topBand" || design === "sideStripe") {
          const [band] = opening.shapes;
          expect(band?.color).toEqual([...rgb(brandPrimary(brand)), 255]);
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
        if (!qpdf || variant !== "logo" || !qpdfTargets.has(design)) return;
        const directory = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-letterheads-"))),
          (path) => Effect.promise(() => rm(path, { recursive: true })),
        );
        const file = join(directory, `${design}-${variant}.pdf`);
        yield* Effect.promise(() => writeFile(file, pdf));
        const check = spawnSync("qpdf", ["--check", file], { encoding: "utf8" });
        expect(check.status, check.stdout + check.stderr).toBe(0);
      }),
  );

  const Pictured = component({
    name: "PicturedLetterhead",
    props: Schema.Struct({
      design: LetterheadDesign,
      brand: Brand,
      artwork: Schema.optional(Schema.Uint8Array),
      highlights: Schema.optional(Schema.Uint8Array),
      printSafe: Schema.optional(PrintSafeSchema),
    }),
    model: Schema.Struct({}),
    message: Schema.Never,
  }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) =>
      h.document(
        Letterhead(h, {
          design: h.props.design,
          brand: h.props.brand,
          artwork: h.props.artwork,
          highlights: h.props.highlights,
          printSafe: h.props.printSafe,
        }).children(h.fragment.nodes(proposal(2))),
      ),
  });
  const art = (name: string) =>
    Effect.promise(() =>
      readFile(new URL(`../../../../apps/docs/public/letterheads/art/${name}`, import.meta.url)),
    ).pipe(Effect.map((bytes) => new Uint8Array(bytes)));

  const pdftoppm = spawnSync("pdftoppm", ["-v"]).status === 0;
  const inked = Effect.fn(function* (pdf: Uint8Array) {
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-letterheads-"))),
      (path) => Effect.promise(() => rm(path, { recursive: true })),
    );
    yield* Effect.promise(() => writeFile(join(directory, "page.pdf"), pdf));
    const args = ["-r", "72", "-f", "1", "-l", "1", "-aa", "no"];
    const run = spawnSync("pdftoppm", [...args, join(directory, "page.pdf"), join(directory, "p")]);
    expect(run.status).toBe(0);
    const ppm = yield* Effect.promise(() => readFile(join(directory, "p-1.ppm")));
    const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(ppm.subarray(0, 32).toString("latin1"));
    if (header === null) return expect.fail("pdftoppm did not write a binary PPM");
    const [width, height] = [Number(header[1]), Number(header[2])];
    return (top: number, bottom: number) => {
      let total = 0;
      for (
        let at = header[0].length + top * width * 3;
        at < header[0].length + bottom * width * 3;
        at += 1
      )
        if ((ppm[at] ?? 255) < 200) total += 1;
      return { total, height };
    };
  });

  it.effect("composes ASCII continuation pages with a 30 point safe edge", () =>
    Effect.gen(function* () {
      const brand = yield* decodeBrand(brands.logo);
      const pdf = yield* composeView(
        Pictured,
        { design: "ascii", brand, printSafe: { edge: 30 } },
        { theme: brandTheme(brand) },
      );
      const core = yield* PdfCore;
      expect((yield* core.document(pdf)).pages.length).toBeGreaterThan(1);
    }),
  );

  it.effect.each(ArtDesign.literals)(
    "bleeds the %s art off the page and pulls it inside an opted-in safe area",
    (design) =>
      Effect.gen(function* () {
        const brand = yield* decodeBrand(brands.logo);
        const options = { theme: brandTheme(brand) };
        const bleed = yield* composeView(Pictured, { design, brand }, options);
        const printSafe = { edge: 15.5, coverage: 0.08 };
        const safe = yield* composeView(Pictured, { design, brand, printSafe }, options);
        expect(safe).not.toEqual(bleed);
        const inset = yield* renderDocument(Pictured, {
          design,
          brand,
          printSafe: { edge: printSafe.edge },
        });
        expect(inset.pages[0]?.printSafe).toEqual(printSafe);
        if (!pdftoppm) return;
        const [open, kept] = [yield* inked(bleed), yield* inked(safe)];
        const { height } = open(0, 0);
        expect(open(height - 3, height).total).toBeGreaterThan(20);
        expect(kept(height - 15, height).total).toBe(0);
        expect(kept(0, 15).total).toBe(0);
        expect(kept(height - 60, height - 15).total).toBeGreaterThan(20);
      }),
  );

  it.effect.each(PhotoDesign.literals)("dithers a user photo into the %s letterhead", (design) =>
    Effect.gen(function* () {
      const brand = yield* decodeBrand(brands.noLogo);
      const options = { theme: brandTheme(brand) };
      const artwork = yield* art("chapada.jpg");
      const highlights = yield* art("chapada-sun.jpg");
      const plain = yield* composeView(Pictured, { design, brand }, options);
      const pictured = yield* composeView(
        Pictured,
        { design, brand, artwork, highlights },
        options,
      );
      expect(pictured).not.toEqual(plain);
      expect(pictured.byteLength).toBeLessThan(150_000);
      expect(yield* composeView(Pictured, { design, brand, artwork, highlights }, options)).toEqual(
        pictured,
      );
      const core = yield* PdfCore;
      const [first = ""] = yield* core.text(pictured, { dropRunningHeaders: false });
      expect(first.replace(/\s+/g, " ")).toContain("Proposta de preços");
      const failure = yield* Effect.flip(
        composeView(Pictured, { design, brand, artwork: new Uint8Array([1, 2, 3, 4]) }, options),
      );
      expect(failure).toMatchObject({ code: "unsupportedImage" });
    }),
  );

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
    }),
  );
});
