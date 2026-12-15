import { expect, it } from "@effect/vitest";
import { ManagedRuntime, Effect, Schema } from "effect";
import { afterAll, describe } from "vitest";
import { composeDocument, PageFooter, SignatureBlock, Text } from "../../dist/compose.js";
import type { ComposeNode } from "../../dist/compose.js";
import { Brand, BrandLogo, fitLogo } from "../../dist/letterheads.js";
import { footerGrowth, letterheadZones, renderLetterhead } from "../../dist/pdf-letterheads.js";
import type { LetterheadContentProps } from "../../dist/pdf-letterheads.js";
import { nodeEngineLayer } from "../../dist/wasm/node.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";
import { brands, squareLogo, wideLogo } from "./letterhead-fixtures.js";

const runtime = ManagedRuntime.make(nodeEngineLayer);
afterAll(() => runtime.dispose());

const body = Array.from({ length: 45 }, (_, index) =>
  Text(`Cláusula ${index + 1}: o fornecedor entrega o objeto no prazo.`, { fontSize: 12 }),
);
const footer = [Text("Rodapé do cliente 2026", { fontSize: 7 })];
const closing = [SignatureBlock({ anchor: "contratante", name: "Ana Souza", role: "Diretora" })];

const firstChild = (node: ComposeNode | undefined) =>
  node?.kind === "view" ? node.children[0] : undefined;

const pagesOf = async (input: LetterheadContentProps, dropRunningHeaders = true) => {
  const document = await runtime.runPromise(renderLetterhead(input));
  const pdf = await runtime.runPromise(composeDocument(document));
  const core = await runtime.runPromise(Effect.service(PdfCore));
  return { document, pages: await runtime.runPromise(core.text(pdf, { dropRunningHeaders })) };
};

describe("renderLetterhead", () => {
  it("keeps the caller footer on every page of a custom image letterhead", async () => {
    const { document, pages } = await pagesOf({
      design: "customImage",
      image: squareLogo.bytes,
      safeMargins: [80, 45, 66, 47],
      body,
      beforeFooter: closing,
      footer,
      signatories: [{ id: "one", name: "Ana Souza" }],
    });
    expect(document.pages[0]).toMatchObject({
      margins: [80, 45, 66, 47],
      background: { children: [{ kind: "image", fit: "cover" }] },
    });
    expect(firstChild(document.pages[0]?.footer)).toEqual(footer[0]);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) expect(page).toContain("Rodapé do cliente 2026");
    expect(pages.at(-1)).toContain("Ana Souza");
    expect(pages.at(-1)).toContain("Diretora");
  });

  it("replaces classic footers, removes them with false and keeps art imprints and rubrics", async () => {
    const caller = PageFooter(footer, { pageCount: false });
    const footerOf = (document: { readonly pages: ReadonlyArray<{ readonly footer?: unknown }> }) =>
      JSON.stringify(document.pages[0]?.footer);
    const standard = await runtime.runPromise(
      renderLetterhead({ design: "classic", brand: brands.logo, body }),
    );
    expect(footerOf(standard)).toContain("licitacoes@axen.com.br");
    for (const custom of [[caller], caller]) {
      const { document, pages } = await pagesOf(
        { design: "classic", brand: brands.logo, body, footer: custom },
        false,
      );
      expect(firstChild(document.pages[0]?.footer)).toEqual(caller);
      expect(footerOf(document)).not.toContain("licitacoes@axen.com.br");
      for (const page of pages) expect(page).toContain("Rodapé do cliente 2026");
    }
    const removed = await runtime.runPromise(
      renderLetterhead({
        design: "classic",
        brand: brands.logo,
        body,
        footer: false,
        signatories: [{ id: "ana", name: "Ana Souza" }],
      }),
    );
    expect(footerOf(removed)).not.toContain("licitacoes@axen.com.br");
    expect(footerOf(removed)).toContain("rubric-ana");
    const art = await pagesOf(
      { design: "chapada", brand: brands.logo, body, footer: [caller] },
      false,
    );
    for (const page of art.pages) expect(page).toContain("Rodapé do cliente 2026");
    expect(art.pages.join("\n")).toContain("Axen");
  });

  it("grows the classic footer safe zone when long legal names wrap", async () => {
    const short = { ...brands.longName, name: "Consórcio Vale" };
    expect(footerGrowth("institutional", brands.longName)).toBeGreaterThan(
      footerGrowth("institutional", short),
    );
    expect(footerGrowth("classic", { name: "Curto" })).toBe(0);
    const bottom = (brand: Brand) => letterheadZones({ design: "institutional", brand }).safe[1];
    expect(bottom(brands.longName)).toBeGreaterThan(bottom(short));
    const zone = letterheadZones({ design: "institutional", brand: brands.longName });
    const document = await runtime.runPromise(
      renderLetterhead({
        design: "institutional",
        brand: brands.longName,
        body: [Text("Corpo")],
      }),
    );
    const core = await runtime.runPromise(Effect.service(PdfCore));
    const inspection = await runtime.runPromise(
      core.inspect(await runtime.runPromise(composeDocument(document)), {
        text: true,
        links: false,
      }),
    );
    const [page] = inspection.text;
    if (page === undefined) return expect.fail("Missing page text");
    const footerTops = Array.from({ length: page.rects.length / 5 }, (_, item) => item * 5)
      .filter((at) => (page.rects[at + 3] ?? 0) < zone.safe[1] + 40)
      .map((at) => page.rects[at + 3] ?? 0);
    expect(footerTops.length).toBeGreaterThan(0);
    for (const top of footerTops) expect(top).toBeLessThanOrEqual(zone.safe[1] + 0.5);
  });

  it.effect("returns the same document through the Effect API", () =>
    Effect.gen(function* () {
      const input: LetterheadContentProps = {
        design: "minimal",
        brand: brands.nameOnly,
        body: [Text("Corpo")],
        footer,
      };
      const document = yield* renderLetterhead(input);
      expect(document).toEqual(
        yield* Effect.promise(() => runtime.runPromise(renderLetterhead(input))),
      );
      const unchanged = yield* renderLetterhead({ ...input, footer: undefined });
      expect(JSON.stringify(unchanged.pages[0]?.footer)).not.toContain("Rodapé");
    }),
  );
});

describe("BrandLogo", () => {
  it.effect("reads intrinsic logo dimensions and honors maxWidth and maxHeight", () =>
    Effect.gen(function* () {
      const logo = yield* Schema.decodeUnknownEffect(BrandLogo)({ bytes: wideLogo.bytes });
      expect(logo.width).toBeUndefined();
      const fitted = fitLogo(logo, 132, 40);
      expect(fitted.width).toBeCloseTo(132);
      expect(fitted.width / fitted.height).toBeCloseTo(720 / 200);
      const capped = fitLogo({ bytes: wideLogo.bytes, maxWidth: 72 }, 132, 40);
      expect(capped.width).toBeCloseTo(72);
      expect(capped.height).toBeCloseTo(20);
      const short = fitLogo({ bytes: squareLogo.bytes, maxHeight: 24 }, 132, 40);
      expect(short).toEqual({ width: 24, height: 24 });
      const scaled = fitLogo({ bytes: wideLogo.bytes, scale: 0.5 }, 132, 40);
      expect(scaled.width).toBeCloseTo(66);
      expect(scaled.height).toBeCloseTo(66 / 3.6);
      const both = fitLogo({ bytes: wideLogo.bytes, scale: 0.5, maxWidth: 40 }, 132, 40);
      expect(both.width).toBeCloseTo(40);
      expect(
        Schema.decodeUnknownResult(BrandLogo)({ bytes: wideLogo.bytes, scale: 0.05 })._tag,
      ).toBe("Failure");
      const declared = fitLogo({ bytes: squareLogo.bytes, width: 400, height: 100 }, 132, 40);
      expect(declared.width / declared.height).toBeCloseTo(4);
      const brand = yield* Schema.decodeUnknownEffect(Brand)({
        name: "Logo automático",
        logo: { bytes: squareLogo.bytes },
      });
      expect(brand.logo?.bytes).toEqual(squareLogo.bytes);
      const unreadable = yield* Effect.flip(
        Schema.decodeUnknownEffect(BrandLogo)({ bytes: new Uint8Array([1, 2, 3]) }),
      );
      expect(unreadable.message).toContain("Logos need width and height");
      expect(
        yield* Schema.decodeUnknownEffect(BrandLogo)({
          bytes: new Uint8Array([1, 2, 3]),
          width: 10,
          height: 5,
        }),
      ).toMatchObject({ width: 10, height: 5 });
    }),
  );

  it("enlarges logos without exceeding the classic header or caller limits", async () => {
    const rendered = async (scale: number, maxWidth?: number) => {
      const logo = await runtime.runPromise(
        Schema.decodeUnknownEffect(BrandLogo)({ bytes: wideLogo.bytes, scale, maxWidth }),
      );
      const { document } = await pagesOf({
        design: "classic",
        brand: { ...brands.logo, logo },
        body: [Text("Corpo")],
      });
      return firstChild(firstChild(document.pages[0]?.firstPage?.header))?.style;
    };
    expect(await rendered(1.2)).toMatchObject({
      width: expect.closeTo(172.8),
      height: expect.closeTo(48),
    });
    expect(await rendered(1.5)).toMatchObject({ width: 216, height: 60 });
    expect(await rendered(2.5)).toMatchObject({ width: 216, height: 60 });
    expect(await rendered(2.5, 90)).toMatchObject({ width: 90, height: 25 });
    expect(Schema.is(BrandLogo)({ bytes: wideLogo.bytes, scale: 2.51 })).toBe(false);
  });

  it("renders a letterhead whose logo omits its pixel size", async () => {
    const { document, pages } = await pagesOf({
      design: "classic",
      brand: { ...brands.logo, logo: { bytes: wideLogo.bytes, maxWidth: 100 } },
      body: [Text("Corpo")],
    });
    expect(JSON.stringify(document.pages[0]?.firstPage)).toContain('"width":100');
    expect(pages[0]).toContain("Corpo");
  });
});
