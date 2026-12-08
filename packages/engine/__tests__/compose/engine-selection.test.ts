import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Digest } from "effect/crypto";
import {
  ComposeRuntime,
  Document,
  Page,
  Paragraph,
  Stack,
  Table,
  Text,
} from "../../dist/compose.js";
import { composeFileLayer } from "../../dist/wasm/compose.js";
import { encodeComposition } from "../../src/composition/encode.js";
import type {
  ComposeDocument,
  ComposeNode,
  ComposeOptions,
  Inline,
  Style,
} from "../../src/composition/config.js";

const layer = composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto]));

const page = (body: ComposeNode): ComposeDocument => Document(Page([body], { margins: 36 }));
const paragraph = (style: Style, content: Inline | readonly Inline[] = "Cláusula primeira.") =>
  page(Paragraph(content, style));

const plain = page(
  Stack([
    Text("Contrato de prestação de serviços", { fontSize: "title", fontWeight: 700 }),
    Paragraph(
      "As partes ajustam entre si o fornecimento de mobiliário corporativo, conforme as especificações, as quantidades e os prazos definidos no termo de referência anexo, que integra este instrumento para todos os efeitos.",
      { textAlign: "justify", textIndent: 18 },
    ),
    Table(
      [Text("Item"), Text("Valor")],
      [Text("Cadeira"), Text("R$ 1.200,00"), Text("Mesa"), Text("R$ 2.400,00")],
    ),
  ]),
);

const typographic: ReadonlyArray<readonly [string, ComposeDocument, ComposeOptions | undefined]> = [
  ["automatic hyphenation", paragraph({ hyphens: "auto" }), undefined],
  ["optimal line breaking", paragraph({ textAlign: "justify", textWrap: "pretty" }), undefined],
  ["ligatures", paragraph({ fontVariantLigatures: "common-ligatures" }), undefined],
  ["numeric variants", paragraph({ fontVariantNumeric: ["tabular-nums"] }), undefined],
  ["small caps", paragraph({ fontVariantCaps: "small-caps" }), undefined],
  ["run language", paragraph({ lang: "en-US" }), undefined],
  ["baseline shift", paragraph({ baselineShift: 3 }), undefined],
  ["soft hyphen", paragraph({}, "contra­tação"), undefined],
  [
    "page reference",
    page(
      Stack([
        { kind: "mark", id: "anexo", style: {} },
        Paragraph([{ kind: "pageRef", target: "anexo" }]),
      ]),
    ),
    undefined,
  ],
  ["leader", paragraph({}, ["Sumário", { kind: "leader" }, "3"]), undefined],
  ["footnote", paragraph({}, ["Prazo", { kind: "footnote", content: ["Dias úteis."] }]), undefined],
  [
    "columns",
    page({ kind: "columns", count: 2, style: {}, children: [Text("Coluna")] }),
    undefined,
  ],
  ["outline mark", page({ kind: "mark", id: "anexo", title: "Anexo", style: {} }), undefined],
  [
    "form field",
    page({ kind: "field", fieldType: "text", name: "nome", style: { width: 120, height: 18 } }),
    undefined,
  ],
  ["document language", plain, { metadata: { language: "pt-BR" } }],
  ["document subject", plain, { metadata: { subject: "Contrato" } }],
  [
    "attachment",
    plain,
    { attachments: [{ name: "planilha.csv", bytes: new Uint8Array([49]), mediaType: "text/csv" }] },
  ],
  ["graphics", page({ kind: "code", symbology: "qr", data: "SK", style: {} }), undefined],
];

const encode = (document: ComposeDocument, options: ComposeOptions = {}) =>
  Effect.gen(function* () {
    const runtime = yield* ComposeRuntime;
    return yield* encodeComposition(document, yield* runtime.fonts, options);
  });

describe("compose engine selection", () => {
  it.effect("keeps documents without typography features on the base engine", () =>
    Effect.gen(function* () {
      const { full } = yield* encode(plain);
      expect(full).toBe(false);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(typographic)("selects the full engine for %s", ([, document, options]) =>
    Effect.gen(function* () {
      const { full } = yield* encode(document, options);
      expect(full).toBe(true);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("renders base documents identically on both engines", () =>
    Effect.gen(function* () {
      const runtime = yield* ComposeRuntime;
      const input = yield* encode(plain, { metadata: { createdAt: "D:20261207000000Z" } });
      const base = yield* runtime.render(input);
      const full = yield* runtime.render({ ...input, full: true });
      expect(new TextDecoder("latin1").decode(base.subarray(0, 5))).toBe("%PDF-");
      expect(full).toEqual(base);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(typographic)(
    "rejects %s on the base engine with a typed failure",
    ([, document, options]) =>
      Effect.gen(function* () {
        const runtime = yield* ComposeRuntime;
        const input = yield* encode(document, options);
        const error = yield* Effect.flip(runtime.render({ ...input, full: false }));
        expect(error._tag).toBe("ComposeError");
        expect(error.code).toBe("composeFailed");
      }).pipe(Effect.provide(layer)),
  );

  it.effect.each(typographic)("composes %s on the full engine", ([, document, options]) =>
    Effect.gen(function* () {
      const runtime = yield* ComposeRuntime;
      const pdf = yield* runtime.render(yield* encode(document, options));
      expect(new TextDecoder("latin1").decode(pdf.subarray(0, 5))).toBe("%PDF-");
    }).pipe(Effect.provide(layer)),
  );
});
