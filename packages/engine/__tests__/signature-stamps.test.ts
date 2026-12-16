import { describe, expect, it, layer } from "@effect/vitest";
import { Effect, MutableRef, Schema } from "effect";
import { TestClock } from "effect/testing";
import { trustAt } from "../../../tooling/testing/cosign.js";
import { Documents } from "@signature-kit/engine/engine";
import { letterheadStamp } from "@signature-kit/engine/pdf-letterheads";
import type { LetterheadDesign } from "@signature-kit/engine/pdf-letterheads";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import {
  ArtRubric,
  ArtStamp,
  composeStamp,
  MIN_STAMP_FONT_SIZE,
  renderStamp,
  RubricMark,
  RubricStrip,
  rubricSource,
  Stamp,
  stampViews,
} from "@signature-kit/engine/pdf-stamps";
import { contrastRatio } from "@signature-kit/engine/letterheads";
import type { StampSource, StampView } from "@signature-kit/engine/pdf-stamps";
import { composeView, renderView } from "@signature-kit/engine/pdf-ui";
import { SIGNATURE_FIELD_SIZE, signatureFieldName } from "@signature-kit/engine/signatories";
import {
  assertStampContrast,
  handwritingPath,
  RUBRIC_SIZE,
  StampArtStyle,
  stampColors,
  stampConfig,
  StampConfigSchema,
  stampPresets,
  stampLines,
  stampSize,
} from "@signature-kit/engine/stamp";
import {
  maskDocument,
  previewFacts,
  signatoryMatches,
  signerFacts,
  freeTextClaims,
  stampTextIssue,
  stampFormatters,
  stampTime,
  StampTimeZone,
} from "../src/stamp-facts.js";
import type { StampConfig, StampData, StampFade, StampPreset } from "@signature-kit/engine/stamp";
import type { StampFacts } from "../src/stamp-facts.js";
import { brands } from "./compose/letterhead-fixtures.js";
import { Signable, signers } from "./compose/signable-fixtures.js";
import {
  exported,
  inside,
  plainText,
  signableLayer,
  signAs,
  signatureReport,
  toneAt,
  words,
} from "./fixtures/signable.js";
import type { Box, Word } from "./fixtures/signable.js";

const data: StampData = {
  name: "Maria Aparecida de Souza",
  document: "***.456.789-**",
  role: "Sócia-administradora",
  organization: "Axen Engenharia",
  issuer: "AC SOLUTI Multipla v5",
  level: "icpBrasil",
  signedAt: new Date("2026-12-08T13:15:00.000Z"),
  reason: "Aprovação do contrato",
  location: "São Paulo/SP",
};
const presets = ["classic", "manuscript", "seal", "compact"] satisfies ReadonlyArray<StampPreset>;
const arts = StampArtStyle.literals;
const artSize = SIGNATURE_FIELD_SIZE;
const gray = (tone: number) => `#${tone.toString(16).padStart(2, "0").repeat(3)}`;
const designs = [
  "classic",
  "chapada",
  "horizon",
  "scanline",
  "stipple",
  "riso",
  "bitmap",
] satisfies ReadonlyArray<LetterheadDesign>;

const random = (seed: number) => {
  const state = MutableRef.make(seed >>> 0);
  return () =>
    MutableRef.updateAndGet(state, (value) => (Math.imul(value, 1664525) + 1013904223) >>> 0) /
    2 ** 32;
};

const fitsPage = Effect.fn(function* (bytes: Uint8Array, size: { width: number; height: number }) {
  const page: Box = [0, 0, size.width, size.height];
  const found = yield* words(bytes);
  for (const word of found) {
    expect(word.page).toBe(0);
    expect(inside(word.box, page, 0.75), `"${word.text}" leaves the stamp`).toBe(true);
  }
  return found;
});

describe("stamp configuration", () => {
  it("declares one size per layout and honours width and aspect", () => {
    expect(stampSize({ layout: "rubric" })).toEqual({ width: 92, height: 44 });
    expect(stampSize({ layout: "horizontal", width: 300 })).toEqual({ width: 300, height: 103.45 });
    expect(stampSize({ layout: "horizontal", width: 300, aspect: 3 })).toEqual({
      width: 300,
      height: 100,
    });
    expect(RUBRIC_SIZE).toEqual({ width: 46, height: 22 });
  });

  it("rejects colors that would not be legible", () => {
    const decode = Schema.decodeUnknownResult(StampConfigSchema);
    const base = { layout: "horizontal", fields: ["name"] };
    expect(decode(base)._tag).toBe("Success");
    expect(decode({ ...base, colors: { ink: "#dddddd" } })._tag).toBe("Failure");
    expect(decode({ ...base, colors: { accent: "#ffee88" } })._tag).toBe("Failure");
    expect(
      decode({
        ...base,
        colors: { ink: "#ffffff", paper: "#111111", accent: "#99ccff", muted: "#bbbbbb" },
      })._tag,
    ).toBe("Success");
    for (const colors of [{ accent: "#777777" }, { muted: "#777777" }])
      expect(decode({ ...base, colors })._tag).toBe("Failure");
    expect(decode({ ...base, width: 12 })._tag).toBe("Failure");
    expect(decode({ ...base, verificationUrl: "http://insecure.example" })._tag).toBe("Failure");
  });

  it.effect("asserts WCAG AA stamp contrast with a typed error", () =>
    Effect.gen(function* () {
      expect(yield* assertStampContrast({})).toEqual(stampColors());
      const failure = yield* Effect.flip(assertStampContrast({ colors: { ink: "#dddddd" } }));
      expect(failure).toMatchObject({
        _tag: "ComposeError",
        code: "invalidDocument",
        reason: "Stamp ink needs a 4.5:1 contrast against paper",
      });
    }),
  );

  it("always prints the organization on its own line, apart from the document", () => {
    const text = (fields: StampConfig["fields"]) =>
      stampLines({ layout: "horizontal", fields }, data).map((line) => [line.field, line.text]);
    expect(text(["name", "document"])).toEqual([
      ["name", data.name],
      ["document", "***.456.789-**"],
      ["organization", "Axen Engenharia"],
    ]);
    expect(text(["name", "document", "organization"])).toEqual([
      ["name", data.name],
      ["document", "***.456.789-**"],
      ["organization", "Axen Engenharia"],
    ]);
  });

  it.effect("round-trips through JSON, image bytes included", () =>
    Effect.gen(function* () {
      const config = {
        ...stampPresets.manuscript,
        handwriting: {
          kind: "image",
          bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2]),
        },
      } satisfies StampConfig;
      const codec = Schema.toCodecJson(StampConfigSchema);
      const text = JSON.stringify(yield* Schema.encodeEffect(codec)(config));
      const parsed: unknown = JSON.parse(text);
      expect(yield* Schema.decodeUnknownEffect(codec)(parsed)).toEqual(config);
    }),
  );

  it("masks CPFs, keeps CNPJs and formats the signing time with its offset", () => {
    expect(maskDocument("123.456.789-09")).toBe("***.456.789-**");
    expect(maskDocument("11222333000181")).toBe("11.222.333/0001-81");
    expect(maskDocument("12ABC34501DE35")).toBe("12.ABC.345/01DE-35");
    expect(maskDocument("12.ABC.345/01DE-35")).toBe("12.ABC.345/01DE-35");
    expect(maskDocument("123")).toBeUndefined();
    expect(stampTime(data.signedAt)).toBe("08/12/2026, 10:15 (UTC-03:00)");
    expect(stampTime(data.signedAt, "UTC")).toBe("08/12/2026, 13:15 (UTC+00:00)");
    expect(stampTime(data.signedAt, "Asia/Kolkata")).toBe("08/12/2026, 18:45 (UTC+05:30)");
    expect(stampTime(data.signedAt)).toBe("08/12/2026, 10:15 (UTC-03:00)");
    expect(stampTime(new Date(Date.UTC(2026, 6, 1, 12)), "UTC")).toBe(
      "01/07/2026, 12:00 (UTC+00:00)",
    );
    expect(() => stampTime(data.signedAt, "Mars/Olympus")).toThrow(RangeError);
    expect(() => stampTime(data.signedAt, "Mars/Olympus")).toThrow(RangeError);
  });

  it("caches stamp formatters only for canonical time zones", () => {
    expect(stampFormatters("America/New_York")).toBe(stampFormatters("America/New_York"));
    expect(stampFormatters("UTC")).toBe(stampFormatters("UTC"));
    const spellings = ["america/new_york", "AMERICA/NEW_YORK", "America/New_york"];
    for (const zone of spellings) {
      expect(stampFormatters(zone)).not.toBe(stampFormatters(zone));
      expect(stampTime(data.signedAt, zone)).toBe("08/12/2026, 08:15 (UTC-05:00)");
    }
  });

  it("derives the stamp facts from the certificate identity alone", () => {
    const person = {
      holderKind: "e-cpf",
      subjectName: "MARIA APARECIDA DE SOUZA:12345678909",
      issuerName: "AC Exemplo v5",
      organization: null,
      brazilian: { cpf: "12345678909", cnpj: null },
    } satisfies Parameters<typeof signerFacts>[0];
    const at = new Date("2026-12-08T13:15:42.900Z");
    const facts = signerFacts(person, at, true);
    expect(signerFacts(person, at, false).level).toBe("electronic");
    expect(facts).toEqual({
      name: "MARIA APARECIDA DE SOUZA",
      document: "***.456.789-**",
      issuer: "AC Exemplo v5",
      level: "icpBrasil",
      signedAt: new Date("2026-12-08T13:15:42.000Z"),
    });
    const plain = signerFacts(
      { ...person, holderKind: "other", brazilian: { cpf: null, cnpj: null } },
      at,
      true,
    );
    expect(plain.level).toBe("electronic");
    expect(plain.document).toBeUndefined();
    expect(signatoryMatches({ name: "Outra Pessoa", document: "123.456.789-09" }, person)).toBe(
      true,
    );
    expect(signatoryMatches({ name: "Maria Aparecida de Souza" }, person)).toBe(true);
    expect(signatoryMatches({ name: "Alice Lima", document: "987.654.321-00" }, person)).toBe(
      false,
    );
    expect(signatoryMatches({ name: "Alice Lima" }, person)).toBe(false);
    const shown =
      "MARIA APARECIDA\nDE SOUZA ***.456.789-** Assinado em 08/12/2026, 10:15 (UTC-03:00)";
    expect(stampTextIssue(shown, facts, undefined, true)).toBeUndefined();
    expect(stampTextIssue(shown.replace("MARIA", "ALICE"), facts, undefined, true)).toBe("name");
    expect(stampTextIssue(shown.replace("456", "111"), facts, undefined, true)).toBe("document");
    expect(stampTextIssue(shown.replace("10:15", "09:15"), facts, undefined, true)).toBe("time");
    expect(stampTextIssue(shown, facts, "UTC", true)).toBe("time");
    expect(stampTextIssue(`${shown} ICP-Brasil`, facts, undefined, true)).toBeUndefined();
    expect(stampTextIssue(`${shown} ICP-Brasil`, plain, undefined, false)).toBe("document");
    expect(stampTextIssue("ST ICP-Brasil", plain, undefined, false)).toBe("level");
    expect(stampTextIssue("Assinatura qualificada", plain, undefined, false)).toBe("level");
    expect(
      stampTextIssue(`${shown} Certificado emitido por AC Exemplo v5`, facts, undefined, true),
    ).toBeUndefined();
    expect(
      stampTextIssue(`${shown}\nCertificado emitido por AC Exem…`, facts, undefined, true),
    ).toBeUndefined();
    expect(
      stampTextIssue(`${shown}\nCertificado emitido por AC\nExemplo v5`, facts, undefined, true),
    ).toBeUndefined();
    expect(
      stampTextIssue(`${shown}\nCertificado emitido por AC Forjada`, facts, undefined, true),
    ).toBe("issuer");
    expect(
      stampTextIssue(`${shown}\nCertificado emitido por AC Exemplo v50`, facts, undefined, true),
    ).toBe("issuer");
    expect(
      stampTextIssue(`${shown}\nCertificado emitido por AC Exemplo`, facts, undefined, true),
    ).toBe("issuer");
    expect(
      stampTextIssue(
        `${shown}\nCertificado emitido por AC Exemplo v5\nEmitido por AC Outra`,
        facts,
        undefined,
        true,
      ),
    ).toBe("issuer");
    const intermediate = { ...facts, issuer: "SignatureKit Test Intermediate" };
    expect(
      stampTextIssue(
        `${shown}\nCertificado emitido por SignatureKit Test Intermediate v5`,
        intermediate,
        undefined,
        true,
      ),
    ).toBe("issuer");
    expect(
      stampTextIssue(
        `${shown}\nCertificado emitido por SignatureKit Test Intermediate\nAssinatura eletrônica`,
        intermediate,
        undefined,
        true,
      ),
    ).toBeUndefined();
    expect(
      stampTextIssue(
        `${shown}\nCertificado emitido por SignatureKit\nTest Intermediate`,
        intermediate,
        undefined,
        true,
      ),
    ).toBeUndefined();
    expect(freeTextClaims("Verifique em validar.iti.gov.br", "electronic")).toBe(false);
    expect(freeTextClaims("Verifique em icp-brasil.example", "electronic")).toBe(true);
    expect(freeTextClaims("Verifique em icp-brasil.example", "icpBrasil")).toBe(false);
    expect(freeTextClaims("Verifique em x.example/12345678909", "icpBrasil")).toBe(true);
    expect(Schema.decodeUnknownResult(StampTimeZone)("America/Sao_Paulo")._tag).toBe("Success");
    expect(Schema.decodeUnknownResult(StampTimeZone)("Mars/Olympus")._tag).toBe("Failure");
    expect(
      Schema.decodeUnknownResult(StampConfigSchema)({
        ...stampPresets.classic,
        timeZone: "Mars/Olympus",
      })._tag,
    ).toBe("Failure");
  });

  it.effect("draws the verification QR Code in vertical stamps", () =>
    Effect.gen(function* () {
      const config = {
        ...stampPresets.manuscript,
        fields: ["name", "document", "time", "verification"],
        qr: true,
      } satisfies StampConfig;
      const size = stampSize(config);
      const tree = (qr: boolean) =>
        renderView((h) =>
          h.document(
            h.page
              .size([size.width, size.height])
              .margins(0)
              .children(Stamp({ ...config, qr })(h, { data, size })),
          ),
        );
      const drawn = JSON.stringify(yield* tree(true));
      expect(drawn).toContain('"symbology":"qr"');
      expect(drawn).toContain("https://validar.iti.gov.br");
      expect(JSON.stringify(yield* tree(false))).not.toContain('"symbology":"qr"');
    }),
  );

  it("previews an electronic signature unless the ICP-Brasil level is backed or simulated", () => {
    const signatory = { id: "ana", name: "Ana Prado", document: "12345678901" };
    const signedAt = new Date("2026-12-08T13:15:00.000Z");
    const icp = (level?: StampFacts["level"]) =>
      stampLines(
        { layout: "horizontal", fields: ["name", "icpBrasil"] },
        previewFacts(signatory, signedAt, level),
      ).find((line) => line.field === "icpBrasil")?.text;
    expect(previewFacts(signatory, signedAt).level).toBe("electronic");
    expect(icp()).toBe("Assinatura eletrônica");
    expect(icp("icpBrasil")).toContain("ICP-Brasil");
  });

  it.effect("leaves rubric previews empty on single-page documents", () =>
    Effect.gen(function* () {
      const signatories = [{ id: "ana", name: "Ana Prado" }];
      const strip = (pages: number | undefined) =>
        renderView((h) =>
          h.document(
            h.page.size([300, 120]).children(
              RubricStrip(
                h,
                signatories,
                {},
                {
                  stamp: stampViews.classic,
                  signedAt: new Date("2026-12-08T13:15:00.000Z"),
                  pages,
                },
              ),
            ),
          ),
        ).pipe(Effect.map((tree) => JSON.stringify(tree)));
      const single = yield* strip(1);
      const several = yield* strip(3);
      expect(yield* strip(undefined)).toBe(several);
      expect(single.length).toBeLessThan(several.length);
      expect(several).toMatch(/"text"|"path"/u);
      expect(single).not.toMatch(/"text"|"path"/u);
    }),
  );

  it("turns drawn strokes into closed, bounded outlines", () => {
    const next = random(7);
    for (const _round of Array.from({ length: 60 }, (_, index) => index)) {
      const strokes = Array.from({ length: 1 + Math.floor(next() * 5) }, () =>
        Array.from(
          { length: 2 + Math.floor(next() * 80) },
          () => [next() * 900 - 200, next() * 400 - 100] satisfies [number, number],
        ),
      );
      const [width, height] = [20 + next() * 200, 8 + next() * 90];
      const path = handwritingPath(strokes, width, height);
      expect(path.filter(({ kind }) => kind === "close")).toHaveLength(strokes.length);
      for (const command of path) {
        if (command.kind === "close") continue;
        for (const [x, y] of command.kind === "curve" ? command.via : [command.point]) {
          expect(x).toBeGreaterThanOrEqual(0);
          expect(x).toBeLessThanOrEqual(width);
          expect(y).toBeGreaterThanOrEqual(0);
          expect(y).toBeLessThanOrEqual(height);
        }
      }
    }
  });
});

layer(signableLayer, { buildPerTest: true })((it) => {
  describe("stamp components", () => {
    it.effect("previews customized stamp and rubric presets using the signing renderer", () =>
      Effect.gen(function* () {
        const config = stampConfig("seal", {
          colors: { accent: "#113355" },
          fields: ["name", "time", "verification"],
          timeZone: "UTC",
          qr: true,
          verificationUrl: "https://example.org/check",
        });
        expect(config.preset).toBe("seal");
        expect(config.colors).toEqual({ ...stampPresets.seal.colors, accent: "#113355" });
        expect(stampPresets.seal.colors.accent).not.toBe(config.colors?.accent);
        const size = { width: 240, height: 84 };
        const bytes = yield* renderStamp({ config, data, size });
        const text = (yield* fitsPage(bytes, size)).map((word) => word.text).join(" ");
        expect(text).toContain("13:15 (UTC+00:00)");
        expect(text).not.toContain(data.document);
        const rubric = yield* renderStamp({ kind: "rubric", config, data });
        expect((yield* fitsPage(rubric, RUBRIC_SIZE)).length).toBeGreaterThan(0);
      }),
    );

    it.effect.each(presets)("%s keeps every glyph inside its declared size", (preset) =>
      Effect.gen(function* () {
        const size = stampSize(stampPresets[preset]);
        const bytes = yield* composeStamp(stampViews[preset], { data, size });
        expect(bytes.length).toBeLessThan(25_000);
        const found = yield* fitsPage(bytes, size);
        const text = found.map(({ text }) => text).join(" ");
        expect(text).toContain("Maria Aparecida de Souza");
        expect(text).toContain("***.456.789-**");
        expect(text).not.toContain("123.456.789-09");
        expect(text).toContain("08/12/2026, 10:15 (UTC-03:00)");
        const rubric = yield* composeStamp(RubricMark(stampPresets[preset]), {
          data,
          size: RUBRIC_SIZE,
        });
        expect(rubric.length).toBeLessThan(25_000);
        yield* fitsPage(rubric, RUBRIC_SIZE);
      }),
    );

    it.effect.each([...presets, "guilloche", "horizon", "stipple", "riso"] satisfies StampPreset[])(
      "%s retains the signer and timestamp in a 160 × 52 pt stamp",
      (preset) =>
        Effect.gen(function* () {
          const size = { width: 160, height: 52 };
          const pdf = yield* composeStamp(stampViews[preset], { data, size });
          expect(pdf.length).toBeLessThan(25_000);
          const found = yield* fitsPage(pdf, size);
          const text = found.map(({ text }) => text).join(" ");
          expect(text).toContain(data.name);
          expect(text).toContain(stampTime(data.signedAt));
        }),
    );

    it.effect(
      "fits short and very long signer data at any allowed size",
      () =>
        Effect.gen(function* () {
          const names = [
            "Li",
            "Ana Luíza Prado",
            "Consórcio Intermunicipal de Desenvolvimento Sustentável, Saneamento Básico e Gestão Integrada de Resíduos Sólidos do Vale do Paraíba Paulista",
            "Pedro de Alcântara Francisco Antônio João Carlos Xavier de Paula Miguel Rafael Joaquim José Gonzaga",
          ];
          const fields: StampConfig["fields"] = [
            "name",
            "document",
            "role",
            "time",
            "reason",
            "location",
            "issuer",
            "icpBrasil",
            "verification",
          ];
          const configs: ReadonlyArray<StampConfig> = [
            {
              layout: "horizontal",
              fields,
              width: 232,
              aspect: 2.9,
              frame: "card",
              mark: "seal",
              handwriting: { kind: "typed", font: "Sacramento" },
            },
            {
              layout: "rubric",
              fields: ["name", "document", "time"],
              width: 92,
              aspect: 2.1,
              frame: "line",
              mark: "none",
            },
            {
              layout: "compact",
              fields,
              width: 48,
              aspect: 2.5,
              frame: "none",
              mark: "bar",
              handwriting: { kind: "typed", font: "Mr Dafoe" },
            },
          ];
          for (const name of names) {
            for (const config of configs) {
              const size = stampSize(config);
              const signer = {
                ...data,
                name,
                role: name === names[2] ? names[2] : undefined,
              };
              const bytes = yield* composeStamp(Stamp(config), { data: signer, size }, "shrink");
              yield* fitsPage(
                bytes,
                size.width >= 48 ? { width: size.width * 3.4, height: size.height * 3.4 } : size,
              );
            }
          }
        }),
      120_000,
    );

    it.effect("keeps stamp text at a readable size or fails a strict fit", () =>
      Effect.gen(function* () {
        const config = {
          layout: "horizontal",
          fields: ["name", "document", "role", "time", "reason", "location", "verification"],
        } satisfies StampConfig;
        const size = stampSize(config);
        const bytes = yield* composeStamp(Stamp(config), { data, size });
        for (const word of yield* fitsPage(bytes, size)) {
          expect(word.box[3] - word.box[1], word.text).toBeGreaterThanOrEqual(MIN_STAMP_FONT_SIZE);
        }
        const tiny = { width: 60, height: 16 };
        const strict = yield* Effect.flip(composeStamp(Stamp(config), { data, size: tiny }));
        expect(strict).toMatchObject({
          _tag: "ComposeError",
          reason: "The stamp does not fit its rectangle",
        });
        const shrunk = yield* composeStamp(Stamp(config), { data, size: tiny }, "shrink");
        expect((yield* words(shrunk)).map(({ text }) => text)).toContain("Maria");
      }),
    );

    it.effect(
      "fails with a typed error when a custom stamp cannot fit, unless shrinking is allowed",
      () =>
        Effect.gen(function* () {
          const Tall: StampView = (h) =>
            h.view.children(
              ...Array.from({ length: 12 }, (_, line) =>
                h.text
                  .style({ fontSize: 9, lineHeight: 1.3 })
                  .children(`Linha ${line + 1} do selo`),
              ),
            );
          const size = { width: 160, height: 60 };
          const strict = yield* Effect.flip(composeStamp(Tall, { data, size }));
          expect(strict).toMatchObject({ _tag: "ComposeError", code: "invalidDocument" });
          const shrunk = yield* composeStamp(Tall, { data, size }, "shrink");
          expect((yield* words(shrunk)).filter(({ text }) => text === "selo")).toHaveLength(12);
          const tiny = yield* Effect.flip(
            composeStamp(Tall, { data, size: { width: 4, height: 2 } }),
          );
          expect(tiny).toMatchObject({ _tag: "ComposeError" });
        }),
    );
  });

  describe("art stamps", () => {
    it.effect.each(arts)(
      "%s keeps its text legible over the art and inside the stamp",
      (style) =>
        Effect.gen(function* () {
          const config = stampPresets[style];
          const design = ArtStamp(config);
          const bytes = yield* composeStamp(design, { data, size: artSize });
          expect(bytes.length, `${style}: ${bytes.length} B`).toBeLessThan(25_000);
          const found = yield* fitsPage(bytes, artSize);
          const text = found.map((word) => word.text).join(" ");
          expect(text).toContain("Maria Aparecida de Souza");
          expect(text).toContain("***.456.789-**");
          expect(text).toContain("08/12/2026, 10:15 (UTC-03:00)");
          const [, , , left] = design.text(artSize);
          const backdrop = yield* composeStamp(design.art, { data, size: artSize });
          const { ink, muted, accent } = stampColors(config.colors);
          for (const word of found.filter(({ box }) => box[0] >= left - 1)) {
            const tone = gray(yield* toneAt(backdrop, 0, word.box));
            expect(contrastRatio(ink, tone), `${style}: "${word.text}" on ${tone}`).toBeGreaterThan(
              4.5,
            );
            expect(
              contrastRatio(muted, tone),
              `${style}: "${word.text}" on ${tone}`,
            ).toBeGreaterThanOrEqual(4.5);
            expect(contrastRatio(accent, tone)).toBeGreaterThanOrEqual(4.5);
          }
          const rubric = yield* composeStamp(ArtRubric(config), { data, size: RUBRIC_SIZE });
          expect(rubric.length).toBeLessThan(25_000);
          yield* fitsPage(rubric, RUBRIC_SIZE);
        }),
      60_000,
    );

    it.effect.each(["horizon", "stipple", "riso"] satisfies StampArtStyle[])(
      "retains the second ink of the %s motif at rubric size",
      (style) =>
        Effect.gen(function* () {
          const config = stampPresets[style];
          const props = { data, size: RUBRIC_SIZE };
          const original = yield* composeStamp(ArtRubric(config), props);
          const changed = yield* composeStamp(
            ArtRubric({ ...config, art: { style, second: "#000000" } }),
            props,
          );
          const box: Box = [0, 0, RUBRIC_SIZE.width * 0.4, RUBRIC_SIZE.height];
          expect(yield* toneAt(original, 0, box)).not.toBe(yield* toneAt(changed, 0, box));
        }),
    );

    it.effect(
      "rejects art that covers the text beyond the guard",
      () =>
        Effect.gen(function* () {
          const design = ArtStamp({
            ...stampPresets.bitmap,
            art: { style: "bitmap", intensity: 1 },
          });
          const failure = yield* Effect.flip(
            composeStamp(
              { ...design, coverage: 0.0001, text: () => [2, 2, 2, 2] },
              {
                data,
                size: artSize,
              },
            ),
          );
          expect(failure).toMatchObject({ _tag: "ComposeError", code: "printCoverageExceeded" });
          const composedStyles = new Set<StampArtStyle>(["bitmap", "guilloche"]);
          const composedFades = new Set<StampFade>(["linear", "moon"]);
          for (const intensity of [0, 0.3, 1]) {
            for (const fade of ["linear", "radial", "moon"] satisfies ReadonlyArray<StampFade>) {
              for (const style of arts) {
                const config = { ...stampPresets[style], art: { style, intensity, fade } };
                expect(Schema.decodeUnknownResult(StampConfigSchema)(config)._tag).toBe("Success");
                if (
                  composedStyles.has(style) &&
                  (intensity === 0 || intensity === 1) &&
                  composedFades.has(fade)
                ) {
                  yield* fitsPage(
                    yield* composeStamp(ArtStamp(config), { data, size: artSize }),
                    artSize,
                  );
                }
              }
            }
          }
        }),
      120_000,
    );

    it.effect.each([90, 180, 270])(
      "keeps the stamp and the rubric upright on /Rotate %s pages",
      (rotate) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const [first] = signers(1);
          if (first === undefined) return yield* Effect.die("signers");
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const core = yield* PdfCore;
          const draft = yield* composeView(Signable, {
            kind: "contract",
            design: "classic",
            brand: brands.logo,
            signatories: [first],
            size: 5,
          });
          const upright = yield* pdf.fields(yield* documents.open(draft));
          const count =
            1 +
            Math.max(...upright.fields.flatMap(({ widgets }) => widgets.map((w) => w.page ?? 0)));
          const turned = yield* core.edit(
            draft,
            Array.from(
              { length: count },
              (_, pageIndex): Parameters<typeof core.edit>[1][number] => ({
                op: "set",
                target: { base: { kind: "page", pageIndex } },
                key: "Rotate",
                value: String(rotate),
              }),
            ),
          );
          const Wide: StampView = (h, { size }) =>
            h.view
              .style({ ...size, justify: "center" })
              .children(h.text.style({ fontSize: 7, textAlign: "center" }).children("visto"));
          const look = { stamp: stampViews.stipple, rubric: Wide };
          const signed = yield* exported(
            yield* signAs(yield* documents.open(turned), { signatory: first, ...look }),
          );
          expect(yield* signatureReport(signed)).toEqual({ valid: 1, coversWhole: true });
          const found = yield* words(signed);
          const last = found.filter(({ page }) => page === count - 1);
          const time = last.find(({ text }) => text === "Assinado");
          if (time === undefined) return yield* Effect.die("stamp text");
          const name = last.find(
            ({ text, box }) => text === "SignatureKit" && Math.abs(box[0] - time.box[0]) < 1,
          );
          if (name === undefined) return yield* Effect.die("stamp name");
          for (const word of [name, time]) {
            expect(word.box[2] - word.box[0]).toBeGreaterThan(word.box[3] - word.box[1]);
          }
          expect(time.box[3]).toBeLessThan(name.box[3]);
          const initials = found.filter(({ page, text }) => page === 0 && text === "visto");
          expect(initials.length).toBeGreaterThanOrEqual(1);
          for (const word of initials) {
            expect(word.box[2] - word.box[0]).toBeGreaterThan(word.box[3] - word.box[1]);
          }
        }),
      60_000,
    );

    it.effect(
      "signs two signatories with classic and stipple art presets on their letterheads",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const people = signers(2);
          const [first, second] = people;
          if (first === undefined || second === undefined) return yield* Effect.die("signers");
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          for (const style of ["guilloche", "stipple"] satisfies ReadonlyArray<StampArtStyle>) {
            const design = designs.find((candidate) => candidate === style) ?? "classic";
            const draft = yield* composeView(Signable, {
              kind: "contract",
              design,
              brand: brands.logo,
              signatories: people,
              size: 5,
            });
            const preset: StampConfig = stampPresets[style];
            const family = preset.fontFamily ?? "Plex Sans";
            const Sample: StampView = (h) =>
              h.text.style({ family, fontSize: 10, fontWeight: 600 }).children("Assinado");
            const [sample] = yield* words(
              yield* composeStamp(Sample, { data, size: { width: 120, height: 30 } }),
            );
            const tall = sample === undefined ? 0 : sample.box[3] - sample.box[1];
            expect(tall).toBeGreaterThan(8);
            const look = { stamp: stampViews[style], rubric: rubricSource(stampPresets[style]) };
            const one = yield* signAs(yield* documents.open(draft), { signatory: first, ...look });
            const two = yield* signAs(one, { signatory: second, ...look });
            const signed = yield* exported(two);
            expect(yield* signatureReport(signed), style).toEqual({ valid: 2, coversWhole: true });
            const report = yield* pdf.fields(two);
            const found = yield* words(signed);
            for (const signatory of people) {
              const widget = report.fields.find(
                ({ name }) => name === signatureFieldName(signatory.id),
              )?.widgets[0];
              const rect = widget?.rect ?? [0, 0, 0, 0];
              const box: Box = [rect[0] ?? 0, rect[1] ?? 0, rect[2] ?? 0, rect[3] ?? 0];
              const stamped = found.filter(
                (word) => word.page === widget?.page && inside(word.box, box, 0.75),
              );
              const size = (word: Word) => ((word.box[3] - word.box[1]) / tall) * 10;
              for (const word of stamped) {
                const floor = word.text === "Assinado" ? 6.5 : 5;
                expect(size(word), `${style}: "${word.text}"`).toBeGreaterThanOrEqual(floor);
              }
              const within = stamped.map(({ text }) => text).join(" ");
              expect(within, style).toContain("SignatureKit Test");
              expect(within, style).toContain("Assinado em");
            }
          }
        }),
      180_000,
    );
  });

  describe("signed stamps", () => {
    const Custom: StampView = (h, { data: signer, size }) =>
      h.row
        .style({
          ...size,
          gap: 6,
          padding: 4,
          align: "center",
          borderWidth: 0.6,
          borderColor: "#7a1f3d",
          borderRadius: 4,
        })
        .children(
          h.code
            .symbology("qr")
            .data("https://validar.iti.gov.br")
            .style({ width: 40, height: 40, shrink: 0 }),
          h.view
            .style({ basis: 1, grow: 1, gap: 1 })
            .children(
              h.text
                .style({ fontSize: 8.5, fontWeight: 700, color: "#7a1f3d", fitSingleLine: true })
                .children(signer.name),
              h.text
                .style({ fontSize: 6, color: "#333333" })
                .children(`Selo próprio · ${signer.role ?? ""}`),
              h.text.style({ fontSize: 6, color: "#333333" }).children("Autorado em Effect UI"),
            ),
        );

    it.effect(
      "signs with a stamp and rubric authored in Effect UI",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const people = signers(2);
          const [first, second] = people;
          if (first === undefined || second === undefined) return yield* Effect.die("signers");
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const source = yield* documents.open(
            yield* composeView(Signable, {
              kind: "contract",
              design: "scanline",
              brand: brands.logo,
              signatories: people,
              size: 5,
            }),
          );
          const Initials: StampView = (h, { data: signer, size }) =>
            h.view
              .style({ ...size, justify: "center" })
              .children(
                h.text
                  .style({ fontSize: 9, fontWeight: 700, color: "#7a1f3d", textAlign: "center" })
                  .children(`rub ${signer.name.slice(0, 1)}`),
              );
          const one = yield* signAs(source, { signatory: first, stamp: Custom, rubric: Initials });
          const two = yield* signAs(one, { signatory: second, stamp: Custom, rubric: Initials });
          const bytes = yield* exported(two);
          expect(yield* signatureReport(bytes)).toEqual({ valid: 2, coversWhole: true });
          const report = yield* pdf.fields(two);
          const found = yield* words(bytes);
          for (const signatory of people) {
            const widget = report.fields.find(
              ({ name }) => name === signatureFieldName(signatory.id),
            )?.widgets[0];
            const rect = widget?.rect ?? [0, 0, 0, 0];
            const box: Box = [rect[0] ?? 0, rect[1] ?? 0, rect[2] ?? 0, rect[3] ?? 0];
            const within = found.filter(
              (word) => word.page === widget?.page && inside(word.box, box, 0.75),
            );
            expect(within.map(({ text }) => text).join(" ")).toContain("Autorado em Effect UI");
          }
          const text = yield* plainText(bytes);
          expect(text).toContain("Selo próprio");
          expect(text.match(/rub S/g)?.length).toBeGreaterThanOrEqual(2);
        }),
      60_000,
    );

    it.effect.each(designs)(
      "%s signs two signatories with every stamp preset",
      (design) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const people = signers(2);
          const [first, second] = people;
          if (first === undefined || second === undefined) return yield* Effect.die("signers");
          const documents = yield* Documents;
          const bytes = yield* composeView(Signable, {
            kind: "declaration",
            design,
            brand: brands.logo,
            signatories: people,
            size: 1,
          });
          const own = letterheadStamp(design, brands.logo);
          expect(Schema.decodeUnknownResult(StampConfigSchema)(own.config)._tag).toBe("Success");
          const looks: ReadonlyArray<{
            readonly stamp: StampSource;
            readonly rubric: StampSource;
          }> = [
            own,
            ...presets.map((preset) => ({
              stamp: stampViews[preset],
              rubric: RubricMark(stampPresets[preset]),
            })),
          ];
          for (const look of looks) {
            const one = yield* signAs(yield* documents.open(bytes), { signatory: first, ...look });
            const two = yield* signAs(one, { signatory: second, ...look });
            const signed = yield* exported(two);
            expect(yield* signatureReport(signed)).toEqual({ valid: 2, coversWhole: true });
            const text = yield* plainText(signed);
            expect(text).toContain("SignatureKit Test Person");
            expect(text).toContain("SignatureKit Test Company");
          }
        }),
      120_000,
    );
  });
});
