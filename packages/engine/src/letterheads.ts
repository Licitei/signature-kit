import { Match, Schema } from "effect";
import { Hex } from "effect/encoding";
import { Box, Document, Image, PageNumber, Rect, Row, Stack, Text, TotalPages } from "./compose.js";
import type { ComposeDocument, ComposeNode, ComposePage, Inline, Style, Theme } from "./compose.js";

const HexColor = Schema.String.check(Schema.isPattern(/^#[a-fA-F0-9]{6}$/));
const cnpjValue = (character: string) => character.charCodeAt(0) - 48;
const cnpjDigit = (characters: readonly string[]) => {
  const total = characters.reduce(
    (sum, character, index) =>
      sum + cnpjValue(character) * (((characters.length - 1 - index) % 8) + 2),
    0,
  );
  const remainder = total % 11;
  return remainder < 2 ? 0 : 11 - remainder;
};
export const Cnpj = Schema.String.check(
  Schema.isPattern(/^[\dA-Z]{2}\.[\dA-Z]{3}\.[\dA-Z]{3}\/[\dA-Z]{4}-\d{2}$/),
  Schema.makeFilter((value: string) => {
    const characters = value.replace(/[./-]/g, "").split("");
    if (characters.every((character) => character === characters[0]))
      return "A CNPJ cannot repeat a single character";
    const base = characters.slice(0, 12);
    const first = cnpjDigit(base);
    const second = cnpjDigit([...base, String(first)]);
    return characters[12] === String(first) && characters[13] === String(second)
      ? true
      : "The CNPJ check digits do not match";
  }),
);
const Pixels = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20000 }));
export const BrandLogo = Schema.Struct({
  bytes: Schema.Uint8Array,
  width: Pixels,
  height: Pixels,
});
export type BrandLogo = typeof BrandLogo.Type;
export const BrandContact = Schema.Struct({
  phone: Schema.optional(Schema.NonEmptyString),
  email: Schema.optional(Schema.NonEmptyString),
  site: Schema.optional(Schema.NonEmptyString),
});
export const BrandColors = Schema.Struct({
  primary: HexColor,
  secondary: Schema.optional(HexColor),
  neutral: Schema.optional(HexColor),
});
export const Brand = Schema.Struct({
  name: Schema.NonEmptyString,
  cnpj: Cnpj,
  address: Schema.NonEmptyString,
  contact: BrandContact,
  logo: Schema.optional(BrandLogo),
  colors: BrandColors,
  fontFamily: Schema.optional(Schema.NonEmptyString),
  tagline: Schema.optional(Schema.NonEmptyString),
});
export type Brand = typeof Brand.Type;
export const LetterheadDesign = Schema.Literals([
  "classic",
  "topBand",
  "sideStripe",
  "minimal",
  "formal",
]);
export type LetterheadDesign = typeof LetterheadDesign.Type;
export type Letterhead = {
  readonly page: Omit<ComposePage, "body">;
  readonly theme: Theme;
};

const WHITE = "#ffffff";
const BLACK = "#000000";
const channels = (hex: string) =>
  [1, 3, 5].map((index) => Number.parseInt(hex.slice(index, index + 2), 16));
const linear = (value: number) => {
  const unit = value / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
};
export const relativeLuminance = (hex: string) => {
  const [red = 0, green = 0, blue = 0] = channels(hex).map(linear);
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};
export const contrastRatio = (first: string, second: string) => {
  const [light, dark] = [relativeLuminance(first), relativeLuminance(second)].sort(
    (left, right) => right - left,
  );
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
};
const mix = (from: string, to: string, amount: number) => {
  const target = channels(to);
  return `#${Hex.encode(
    Uint8Array.from(channels(from), (value, index) =>
      Math.round(value + ((target[index] ?? value) - value) * amount),
    ),
  )}`;
};
const legible = (color: string, background: string, minimum: number) => {
  const toward = relativeLuminance(background) > 0.18 ? BLACK : WHITE;
  const step = Array.from({ length: 21 }, (_, index) => index / 20).find(
    (amount) => contrastRatio(mix(color, toward, amount), background) >= minimum,
  );
  return mix(color, toward, step ?? 1);
};
export const textOn = (background: string, ink: string) => {
  const strong = [WHITE, ink, BLACK].find((color) => contrastRatio(color, background) >= 4.5);
  const chosen =
    strong ??
    (contrastRatio(WHITE, background) >= contrastRatio(BLACK, background) ? WHITE : BLACK);
  const soft = [0.3, 0.25, 0.2, 0.15, 0.1, 0.05, 0]
    .map((amount) => mix(chosen, background, amount))
    .find((color) => contrastRatio(color, background) >= 4.5);
  return { strong: chosen, soft: soft ?? chosen };
};

export const brandTheme = (brand: Brand): Theme => {
  const neutral = brand.colors.neutral ?? "#5d6970";
  return {
    accent: legible(brand.colors.primary, WHITE, 4.5),
    ink: legible(mix(neutral, BLACK, 0.74), WHITE, 12),
    line: mix(neutral, WHITE, 0.76),
    muted: legible(neutral, WHITE, 4.5),
    paper: mix(neutral, WHITE, 0.95),
    tint: mix(brand.colors.primary, WHITE, 0.9),
    white: WHITE,
    ...(brand.fontFamily === undefined ? {} : { fontFamily: brand.fontFamily }),
  };
};

const graphemes = new Intl.Segmenter("pt-BR", { granularity: "grapheme" });
const leading = (text: string) =>
  graphemes.segment(text)[Symbol.iterator]().next().value?.segment ?? "";
const SUFFIXES = new Set(["LTDA", "SA", "S/A", "ME", "EPP", "EIRELI", "MEI", "SS", "CIA"]);
const PARTICLES = new Set(["DE", "DA", "DO", "DAS", "DOS", "E", "&"]);
export const initials = (name: string) => {
  const words = name
    .toLocaleUpperCase("pt-BR")
    .split(/\s+/)
    .map((word) => word.replace(/[^\p{L}\p{M}\p{N}&/]/gu, ""))
    .filter((word) => word.length > 0 && !SUFFIXES.has(word.replace(/\./g, "")));
  const significant = words.filter((word) => !PARTICLES.has(word));
  const source = significant.length > 0 ? significant : words;
  const letters = source.slice(0, 2).map(leading);
  return letters.join("") || leading(name.trim()).toLocaleUpperCase("pt-BR");
};

export const fitLogo = (logo: BrandLogo, maxWidth: number, maxHeight: number) => {
  const width = Math.min(maxWidth, (maxHeight * logo.width) / logo.height);
  return { width, height: (width * logo.height) / logo.width };
};

const upper = (value: string) => value.toLocaleUpperCase("pt-BR");
const display = (name: string, size: number) =>
  name.length > 90 ? size * 0.68 : name.length > 56 ? size * 0.8 : size;
const contacts = (brand: Brand) =>
  [brand.contact.phone, brand.contact.email, brand.contact.site].filter(
    (value): value is string => value !== undefined,
  );
const legal = (brand: Brand) => `${brand.name}  ·  CNPJ ${brand.cnpj}`;
const pageOf = (style: Style = {}): ComposeNode =>
  Text(["Página ", PageNumber(), " de ", TotalPages()] satisfies Inline[], {
    fontSize: 7.5,
    color: "muted",
    letterSpacing: 0.2,
    ...style,
  });
const note = (text: string, style: Style = {}) =>
  Text(text, { fontSize: 7.5, lineHeight: 1.4, color: "muted", ...style });
const hairline = (style: Style = {}) => Rect({ background: "line", height: 0.5, ...style });
const logoImage = (logo: BrandLogo, maxWidth: number, maxHeight: number, style: Style = {}) =>
  Image(logo.bytes, { ...fitLogo(logo, maxWidth, maxHeight), shrink: 0, ...style });
const centered = { justify: "center", align: "center" } satisfies Style;
const monogram = (brand: Brand, size: number, style: Style, letters: Style = {}) =>
  Box(
    [
      Text(initials(brand.name), {
        fontSize: size * 0.4,
        fontWeight: 700,
        letterSpacing: size * 0.02,
        lineHeight: 1,
        textAlign: "center",
        ...letters,
      }),
    ],
    { width: size, height: size, shrink: 0, ...centered, ...style },
  );

const classic = (brand: Brand): Letterhead => {
  const mark =
    brand.logo === undefined
      ? monogram(
          brand,
          46,
          { borderRadius: 23, borderColor: "accent", borderWidth: 0.9 },
          {
            color: "accent",
          },
        )
      : logoImage(brand.logo, 180, 58);
  const footer = Stack(
    [
      hairline({ margin: [0, 0, 7, 0] }),
      note(legal(brand), { color: "ink", fontWeight: 500, textAlign: "center" }),
      note(brand.address, { textAlign: "center" }),
      note(contacts(brand).join("   ·   "), { textAlign: "center" }),
      pageOf({ textAlign: "center", margin: [5, 0, 0, 0] }),
    ],
    { gap: 1 },
  );
  return {
    theme: brandTheme(brand),
    page: {
      size: "A4",
      margins: [40, 64, 34, 64],
      header: Stack(
        [
          Text(upper(brand.name), {
            fontSize: 7.5,
            fontWeight: 500,
            letterSpacing: 1.6,
            color: "muted",
            textAlign: "center",
          }),
          hairline({ background: "accent", width: 36 }),
        ],
        { gap: 8, align: "center", margin: [0, 0, 30, 0] },
      ),
      footer,
      firstPage: {
        margins: [46, 64, 34, 64],
        header: Stack(
          [
            mark,
            Stack(
              [
                Text(brand.name, {
                  fontSize: display(brand.name, brand.logo === undefined ? 17 : 12.5),
                  fontWeight: 700,
                  lineHeight: 1.2,
                  color: brand.logo === undefined ? "ink" : "accent",
                  textAlign: "center",
                }),
                ...(brand.tagline === undefined
                  ? []
                  : [
                      Text(brand.tagline, {
                        fontSize: 8.5,
                        fontStyle: "italic",
                        color: "muted",
                        textAlign: "center",
                      }),
                    ]),
              ],
              { gap: 3, maxWidth: 400 },
            ),
            hairline({ background: "accent", height: 0.75, margin: [6, 0, 0, 0] }),
          ],
          { gap: 10, align: "center", margin: [0, 0, 34, 0] },
        ),
      },
    },
  };
};

const topBand = (brand: Brand): Letterhead => {
  const fill = brand.colors.primary;
  const theme = brandTheme(brand);
  const on = textOn(fill, theme.ink ?? BLACK);
  const side = 56;
  const edge = brand.colors.secondary ?? mix(fill, BLACK, 0.28);
  const bleed = (top: number, bottom: number): Style => ({
    margin: [-top, -side, bottom, -side],
  });
  const mark =
    brand.logo === undefined
      ? monogram(brand, 44, { borderColor: on.strong, borderWidth: 1 }, { color: on.strong })
      : Box([logoImage(brand.logo, 132, 40)], {
          background: WHITE,
          width: fitLogo(brand.logo, 132, 40).width + 20,
          padding: [8, 10, 8, 10],
          borderRadius: 2,
          shrink: 0,
        });
  const lines = contacts(brand);
  return {
    theme,
    page: {
      size: "A4",
      margins: [0, side, 30, side],
      header: Stack(
        [
          Box(
            [
              Row(
                [
                  Text(upper(brand.name), {
                    fontSize: 7.5,
                    fontWeight: 700,
                    letterSpacing: 1.5,
                    color: on.strong,
                    basis: 1,
                    grow: 1,
                  }),
                  Text(`CNPJ ${brand.cnpj}`, {
                    fontSize: 7.5,
                    color: on.soft,
                    textAlign: "right",
                    width: 150,
                    shrink: 0,
                  }),
                ],
                { gap: 16, align: "center" },
              ),
            ],
            { background: fill, padding: [11, side, 10, side], ...bleed(0, 0) },
          ),
          Rect({ background: edge, height: 2, ...bleed(0, 26) }),
        ],
        {},
      ),
      footer: Stack(
        [
          hairline({ margin: [0, 0, 8, 0] }),
          Row(
            [
              Stack([note(legal(brand), { color: "ink", fontWeight: 500 }), note(brand.address)], {
                basis: 1,
                grow: 1,
              }),
              Stack([pageOf({ textAlign: "right" })], { width: 90, shrink: 0 }),
            ],
            { gap: 16, align: "end" },
          ),
        ],
        {},
      ),
      firstPage: {
        header: Stack(
          [
            Box(
              [
                Row(
                  [
                    mark,
                    Stack(
                      [
                        Text(brand.name, {
                          fontSize: display(brand.name, 19),
                          fontWeight: 700,
                          lineHeight: 1.15,
                          color: on.strong,
                        }),
                        ...(brand.tagline === undefined
                          ? []
                          : [Text(brand.tagline, { fontSize: 9, color: on.soft })]),
                      ],
                      { gap: 4, basis: 1, grow: 1 },
                    ),
                  ],
                  { gap: 18, align: "center" },
                ),
              ],
              { background: fill, padding: [34, side, 28, side], ...bleed(0, 0) },
            ),
            Rect({ background: edge, height: 3, ...bleed(0, 0) }),
            Row(
              [
                note(`CNPJ ${brand.cnpj}`, {
                  color: "ink",
                  fontWeight: 500,
                  width: 130,
                  shrink: 0,
                }),
                note(lines.join("   ·   "), { textAlign: "right", basis: 1, grow: 1 }),
              ],
              { gap: 16, align: "center", padding: [9, 0, 9, 0] },
            ),
            hairline({ margin: [0, 0, 30, 0] }),
          ],
          {},
        ),
      },
    },
  };
};

const sideStripe = (brand: Brand): Letterhead => {
  const fill = brand.colors.primary;
  const theme = brandTheme(brand);
  const on = textOn(fill, theme.ink ?? BLACK);
  const second = brand.colors.secondary ?? mix(fill, WHITE, 0.55);
  const stripe = (width: number) =>
    Row(
      [
        Rect({ background: fill, width, height: "100%", shrink: 0 }),
        Rect({ background: second, width: 2.5, height: "100%", shrink: 0, margin: [0, 0, 0, 3] }),
      ],
      { height: "100%" },
    );
  const mark =
    brand.logo === undefined
      ? monogram(brand, 42, { background: fill }, { color: on.strong })
      : logoImage(brand.logo, 170, 50);
  return {
    theme,
    page: {
      size: "A4",
      margins: [40, 54, 32, 84],
      background: stripe(14),
      header: Stack(
        [
          Row(
            [
              Text(upper(brand.name), {
                fontSize: 7.5,
                fontWeight: 700,
                letterSpacing: 1.4,
                color: "accent",
                basis: 1,
                grow: 1,
              }),
              note(`CNPJ ${brand.cnpj}`, { textAlign: "right", width: 150, shrink: 0 }),
            ],
            { gap: 16, align: "center" },
          ),
          hairline(),
        ],
        { gap: 8, margin: [0, 0, 28, 0] },
      ),
      footer: Row(
        [
          Stack(
            [
              note(legal(brand), { color: "ink", fontWeight: 500 }),
              note(brand.address),
              note(contacts(brand).join("   ·   ")),
            ],
            { basis: 1, grow: 1 },
          ),
          Stack([pageOf({ textAlign: "right", color: "accent", fontWeight: 500 })], {
            width: 90,
            shrink: 0,
          }),
        ],
        { gap: 16, align: "end" },
      ),
      firstPage: {
        margins: [52, 54, 32, 84],
        background: stripe(26),
        header: Stack(
          [
            Row(
              [
                Stack(
                  [
                    mark,
                    Text(brand.name, {
                      fontSize: display(brand.name, 17),
                      fontWeight: 700,
                      lineHeight: 1.15,
                      color: "ink",
                      margin: [6, 0, 0, 0],
                    }),
                    ...(brand.tagline === undefined
                      ? []
                      : [Text(brand.tagline, { fontSize: 9, color: "accent" })]),
                  ],
                  { gap: 4, basis: 1, grow: 1 },
                ),
                Stack(
                  [
                    note(`CNPJ ${brand.cnpj}`, { color: "ink", textAlign: "right" }),
                    ...contacts(brand).map((line) => note(line, { textAlign: "right" })),
                  ],
                  { width: 150, shrink: 0 },
                ),
              ],
              { gap: 18, align: "end" },
            ),
            hairline({ margin: [18, 0, 0, 0] }),
          ],
          { margin: [0, 0, 30, 0] },
        ),
      },
    },
  };
};

const minimal = (brand: Brand): Letterhead => {
  const mark =
    brand.logo === undefined
      ? Text(initials(brand.name), {
          fontSize: 13,
          fontWeight: 700,
          letterSpacing: 1,
          color: "accent",
          lineHeight: 1,
          width: 34,
          shrink: 0,
        })
      : logoImage(brand.logo, 96, 26);
  return {
    theme: brandTheme(brand),
    page: {
      size: "A4",
      margins: [38, 60, 32, 60],
      header: Stack(
        [
          Row(
            [
              Text(brand.name, { fontSize: 7.5, fontWeight: 500, color: "ink", basis: 1, grow: 1 }),
              Stack([pageOf({ textAlign: "right" })], { width: 90, shrink: 0 }),
            ],
            { gap: 16, align: "center" },
          ),
          hairline(),
        ],
        { gap: 8, margin: [0, 0, 26, 0] },
      ),
      footer: Stack(
        [
          hairline({ margin: [0, 0, 7, 0] }),
          Row(
            [
              Stack([note(legal(brand), { color: "ink" }), note(brand.address)], {
                basis: 1,
                grow: 1,
              }),
              Stack([pageOf({ textAlign: "right" })], { width: 90, shrink: 0 }),
            ],
            { gap: 16, align: "end" },
          ),
        ],
        {},
      ),
      firstPage: {
        margins: [44, 60, 32, 60],
        header: Stack(
          [
            Row(
              [
                mark,
                Stack(
                  [
                    Text(brand.name, {
                      fontSize: 10.5,
                      fontWeight: 500,
                      lineHeight: 1.25,
                      color: "ink",
                    }),
                    ...(brand.tagline === undefined ? [] : [note(brand.tagline, { fontSize: 8 })]),
                  ],
                  { gap: 1, basis: 1, grow: 1 },
                ),
                Stack(
                  contacts(brand).map((line) => note(line, { textAlign: "right" })),
                  { width: 150, shrink: 0 },
                ),
              ],
              { gap: 14, align: "start" },
            ),
            hairline(),
          ],
          { gap: 14, margin: [0, 0, 32, 0] },
        ),
      },
    },
  };
};

const formal = (brand: Brand): Letterhead => {
  const theme = brandTheme(brand);
  const seal = (size: number, letters: boolean) =>
    Box(
      [
        Box(
          letters
            ? [
                Text(initials(brand.name), {
                  fontSize: size * 0.3,
                  fontWeight: 700,
                  letterSpacing: size * 0.02,
                  lineHeight: 1,
                  color: "accent",
                  textAlign: "center",
                }),
              ]
            : [],
          {
            width: size * 0.82,
            height: size * 0.82,
            borderRadius: size * 0.41,
            borderColor: "accent",
            borderWidth: Math.max(0.5, size * 0.008),
            ...centered,
          },
        ),
      ],
      {
        width: size,
        height: size,
        borderRadius: size / 2,
        borderColor: "accent",
        borderWidth: Math.max(1, size * 0.022),
        shrink: 0,
        ...centered,
      },
    );
  const watermark = Box(
    [
      brand.logo === undefined
        ? Box([seal(300, false)], { opacity: 0.05 })
        : logoImage(brand.logo, 320, 240, { opacity: 0.06, rotate: -30 }),
    ],
    { height: "100%", ...centered },
  );
  const doubleRule = (heavy: number) =>
    Stack(
      [Rect({ background: "accent", height: heavy }), Rect({ background: "accent", height: 0.4 })],
      { gap: 1.6 },
    );
  return {
    theme,
    page: {
      size: "A4",
      margins: [40, 64, 34, 64],
      background: watermark,
      header: Stack(
        [
          Text(upper(brand.name), {
            fontSize: 7.5,
            fontWeight: 700,
            letterSpacing: 1.8,
            color: "ink",
            textAlign: "center",
          }),
          doubleRule(0.8),
        ],
        { gap: 8, margin: [0, 0, 28, 0] },
      ),
      footer: Stack(
        [
          Rect({ background: "accent", height: 0.4, margin: [0, 0, 7, 0] }),
          Row(
            [
              Stack(
                [
                  note(legal(brand), { color: "ink", fontWeight: 500 }),
                  note(brand.address),
                  note(contacts(brand).join("   ·   ")),
                ],
                { basis: 1, grow: 1 },
              ),
              Stack([pageOf({ textAlign: "right", color: "ink" })], { width: 90, shrink: 0 }),
            ],
            { gap: 16, align: "end" },
          ),
        ],
        {},
      ),
      firstPage: {
        margins: [44, 64, 34, 64],
        header: Stack(
          [
            brand.logo === undefined ? seal(54, true) : logoImage(brand.logo, 170, 58),
            Text(upper(brand.name), {
              fontSize: display(brand.name, 12),
              fontWeight: 700,
              letterSpacing: 2,
              lineHeight: 1.3,
              color: "ink",
              textAlign: "center",
              maxWidth: 420,
            }),
            ...(brand.tagline === undefined
              ? []
              : [
                  Text(brand.tagline, {
                    fontSize: 8,
                    color: "muted",
                    letterSpacing: 0.6,
                    textAlign: "center",
                  }),
                ]),
            Stack([doubleRule(1.2)], { width: "100%", margin: [6, 0, 0, 0] }),
          ],
          { gap: 6, align: "center", margin: [0, 0, 34, 0] },
        ),
      },
    },
  };
};

export const letterhead = (design: LetterheadDesign, brand: Brand): Letterhead =>
  Match.value(design).pipe(
    Match.when("classic", () => classic(brand)),
    Match.when("topBand", () => topBand(brand)),
    Match.when("sideStripe", () => sideStripe(brand)),
    Match.when("minimal", () => minimal(brand)),
    Match.when("formal", () => formal(brand)),
    Match.exhaustive,
  );

export const letterheadDocument = (
  furniture: Letterhead,
  body: readonly ComposeNode[],
): ComposeDocument => Document({ ...furniture.page, body: Stack(body) });
