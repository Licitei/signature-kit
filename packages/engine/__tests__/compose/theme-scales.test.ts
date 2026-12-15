import { readFile } from "node:fs/promises";
import { Effect, ManagedRuntime, Schema } from "effect";
import { afterAll, describe, expect, it } from "vitest";
import { composeDocument, Document, Image, Page, Stack, Text } from "../../dist/compose.js";
import type { ComposeDocument, ComposeFont, ComposeOptions } from "../../dist/compose.js";
import { Brand, brandTheme } from "../../dist/letterheads.js";
import { renderStamp } from "../../dist/pdf-stamps.js";
import { StampConfigSchema } from "../../dist/stamp.js";
import type { StampData } from "../../dist/stamp.js";
import { nodeEngineLayer } from "../../dist/wasm/node.js";
import { PdfCore } from "../../dist/wasm/pdf-core.js";

const runtime = ManagedRuntime.make(nodeEngineLayer);
afterAll(() => runtime.dispose());

const bytesOf = (url: URL) => readFile(url).then((buffer) => new Uint8Array(buffer));
const asset = (name: string) => bytesOf(new URL(`../../dist/wasm/${name}`, import.meta.url));
const crate = (path: string) => bytesOf(new URL(`../../../../crates/${path}`, import.meta.url));

const layout = (document: ComposeDocument, options: ComposeOptions = {}) =>
  runtime.runPromise(
    Effect.gen(function* () {
      const core = yield* PdfCore;
      const pdf = yield* composeDocument(document, options);
      const { text } = yield* core.inspect(pdf, { text: true, links: false });
      return text.map(({ text, rects }) => ({ text, rects: Array.from(rects) }));
    }),
  );

const paragraph =
  "Responsabilidade extracontratual desproporcionalmente inconstitucionalíssima e institucionalização.";

describe("theme scales", () => {
  it("resolves fontSize tokens through theme.type", async () => {
    const doc = (fontSize: "body" | number) => Document(Page([Text("Escala", { fontSize })]));
    const themed = await layout(doc("body"), { theme: { type: { body: 21 } } });
    expect(themed).toEqual(await layout(doc(21)));
    expect(themed).not.toEqual(await layout(doc("body")));
  });

  it("resolves spacing tokens through theme.space", async () => {
    const doc = (margin: "xl" | number) =>
      Document(Page([Stack([Text("Antes"), Text("Depois", { margin: [margin, 0, 0, 0] })])]));
    const themed = await layout(doc("xl"), { theme: { space: { xl: 90 } } });
    expect(themed).toEqual(await layout(doc(90)));
    expect(themed).not.toEqual(await layout(doc("xl")));
  });

  it("rejects non-positive type steps", () =>
    expect(
      runtime.runPromise(
        Effect.flip(composeDocument(Document(Page([Text("x")])), { theme: { type: { body: 0 } } })),
      ),
    ).resolves.toMatchObject({ code: "invalidDocument" }));
});

describe("hyphens inheritance", () => {
  const column = (style: { readonly hyphens?: "auto" }) =>
    Text(paragraph, { width: 120, lang: "pt-BR", textAlign: "justify", ...style });

  it("passes Page.style hyphens down to child text nodes", async () => {
    const inherited = await layout(
      Document(Page([Stack([column({})])], { style: { hyphens: "auto" } })),
    );
    expect(inherited).toEqual(await layout(Document(Page([Stack([column({ hyphens: "auto" })])]))));
    expect(inherited).not.toEqual(await layout(Document(Page([Stack([column({})])]))));
  });
});

describe("images", () => {
  it("embeds WebP bytes in Image nodes through the photo pipeline", async () => {
    const webp = await crate("compose/tests/fixtures/webp/lossy.webp");
    const pdf = await runtime.runPromise(
      composeDocument(Document(Page([Image(webp, { height: 60 }), Text("Foto")]))),
    );
    expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
    const failure = await runtime.runPromise(
      Effect.flip(composeDocument(Document(Page([Image(new TextEncoder().encode("GIF89a"), {})])))),
    );
    expect(failure).toMatchObject({ code: "unsupportedImage" });
  });
});

describe("custom typography", () => {
  it("accepts registered custom families on brands and stamps", async () => {
    const regular = await asset("Geist-Regular.ttf");
    const fonts = [
      { family: "Marca Sans", weight: 400, style: "normal", bytes: regular } satisfies ComposeFont,
    ];
    const data = {
      name: "Maria Souza",
      issuer: "AC Teste",
      level: "electronic",
      signedAt: new Date("2026-12-01T12:00:00Z"),
    } satisfies StampData;
    await runtime.runPromise(
      Effect.gen(function* () {
        const brand = yield* Schema.decodeUnknownEffect(Brand)({
          name: "Licitei",
          typography: { heading: "Sora", body: "Marca Sans" },
        });
        const theme = brandTheme(brand);
        expect(theme.fontFamily).toBe("Marca Sans");
        const doc = Document(Page([Text("Proposta")]));
        expect(yield* Effect.flip(composeDocument(doc, { theme }))).toMatchObject({
          code: "invalidFont",
        });
        const pdf = yield* composeDocument(doc, { theme, fonts });
        expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
        const config = yield* Schema.decodeUnknownEffect(StampConfigSchema)({
          layout: "horizontal",
          fields: ["name"],
          fontFamily: "Marca Sans",
        });
        const stamp = yield* renderStamp({ config, data, fonts });
        expect(new TextDecoder().decode(stamp.subarray(0, 5))).toBe("%PDF-");
      }),
    );
  });
});
