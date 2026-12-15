import type { PresetEntry } from "./preset-catalog.js";
import { artCopy, presetCopy } from "./preset-catalog.js";
import { Effect, Match, Schema } from "effect";
import type { PathCommand } from "./compose.js";
import { FontFamily, ScriptFamily } from "./fonts.js";
export { contrastRatio, meetsWcagAA } from "./composition/colors.js";
import { meetsWcagAA } from "./composition/colors.js";
import { ComposeError } from "./composition/config.js";
import { StampFactsSchema, StampTimeZone, stampText, stampTime, stampType } from "./stamp-facts.js";

const HexColor = Schema.String.check(Schema.isPattern(/^#[a-fA-F0-9]{6}$/));
const Label = Schema.NonEmptyString.check(Schema.isMaxLength(160));

export const StampLayout = Schema.Literals(["horizontal", "vertical", "compact", "rubric"]);
export type StampLayout = typeof StampLayout.Type;

export const StampField = Schema.Literals([
  "name",
  "document",
  "organization",
  "role",
  "time",
  "reason",
  "location",
  "issuer",
  "icpBrasil",
  "verification",
]);
export type StampField = typeof StampField.Type;

const StrokePoint = Schema.Tuple([Schema.Finite, Schema.Finite]);
export const StampStroke = Schema.Array(StrokePoint).check(
  Schema.isMinLength(2),
  Schema.isMaxLength(512),
);
export type StampStroke = typeof StampStroke.Type;

export const StampHandwriting = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("drawn"),
    strokes: Schema.Array(StampStroke).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  }),
  Schema.Struct({
    kind: Schema.Literal("image"),
    bytes: Schema.Uint8Array.check(Schema.isMinLength(8), Schema.isMaxLength(512 * 1024)),
  }),
  Schema.Struct({
    kind: Schema.Literal("typed"),
    font: ScriptFamily,
  }),
]);
export type StampHandwriting = typeof StampHandwriting.Type;

export const StampColors = Schema.Struct({
  ink: Schema.optional(HexColor),
  accent: Schema.optional(HexColor),
  muted: Schema.optional(HexColor),
  paper: Schema.optional(HexColor),
  line: Schema.optional(HexColor),
});
export type StampColors = typeof StampColors.Type;

export type StampPalette = { readonly [Key in keyof StampColors]-?: string };

const defaultColors = {
  ink: "#16202a",
  accent: "#1d4f91",
  muted: "#5b6672",
  paper: "#ffffff",
  line: "#c9d1da",
} satisfies StampPalette;

export const stampColors = (colors: StampColors = {}): StampPalette => ({
  ink: colors.ink ?? defaultColors.ink,
  accent: colors.accent ?? defaultColors.accent,
  muted: colors.muted ?? defaultColors.muted,
  paper: colors.paper ?? defaultColors.paper,
  line: colors.line ?? defaultColors.line,
});

const stampContrastIssue = (colors: StampColors | undefined): string | undefined => {
  const { ink, accent, muted, paper } = stampColors(colors);
  if (!meetsWcagAA(ink, paper)) return "Stamp ink needs a 4.5:1 contrast against paper";
  if (!meetsWcagAA(accent, paper)) return "Stamp accent needs a 4.5:1 contrast against paper";
  if (!meetsWcagAA(muted, paper)) return "Stamp muted text needs a 4.5:1 contrast";
  return undefined;
};

export const StampArtStyle = Schema.Literals([
  "chapada",
  "horizon",
  "scanline",
  "stipple",
  "riso",
  "bitmap",
  "ascii",
  "portrait",
  "guilloche",
]);
export type StampArtStyle = typeof StampArtStyle.Type;

export const StampFade = Schema.Literals(["linear", "radial", "moon"]);
export type StampFade = typeof StampFade.Type;

const StampArtFields = {
  style: StampArtStyle,
  intensity: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  fade: Schema.optional(StampFade),
  second: Schema.optional(HexColor),
};
const StampPhoto = Schema.isMaxLength(1024 * 1024);
export const StampArt = Schema.Struct({
  ...StampArtFields,
  photo: Schema.optional(Schema.Uint8Array.check(Schema.isMinLength(8), StampPhoto)),
});
export type StampArt = typeof StampArt.Type;

export const StampPreset = Schema.Literals([
  "classic",
  "manuscript",
  "seal",
  "compact",
  ...StampArtStyle.literals,
]);
export type StampPreset = typeof StampPreset.Type;

export const StampConfigSchema = Schema.Struct({
  preset: Schema.optional(StampPreset),
  layout: StampLayout,
  fields: Schema.Array(StampField).check(Schema.isMaxLength(10)),
  handwriting: Schema.optional(StampHandwriting),
  colors: Schema.optional(StampColors),
  fontFamily: Schema.optional(FontFamily),
  frame: Schema.optional(Schema.Literals(["none", "line", "card"])),
  mark: Schema.optional(Schema.Literals(["none", "bar", "seal"])),
  width: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 48, maximum: 420 }))),
  aspect: Schema.optional(Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 6 }))),
  role: Schema.optional(Label),
  timeZone: Schema.optional(StampTimeZone),
  verificationUrl: Schema.optional(Schema.String.check(Schema.isPattern(/^https:\/\/[^\s]+$/))),
  qr: Schema.optional(Schema.Boolean),
  art: Schema.optional(StampArt),
}).check(
  Schema.makeFilter(
    ({ colors }: { readonly colors?: StampColors | undefined }) =>
      stampContrastIssue(colors) ?? true,
  ),
);
export type StampConfig = typeof StampConfigSchema.Type;

export const assertStampContrast = (config: {
  readonly colors?: StampColors | undefined;
}): Effect.Effect<StampPalette, ComposeError> => {
  const issue = stampContrastIssue(config.colors);
  return issue === undefined
    ? Effect.succeed(stampColors(config.colors))
    : Effect.fail(new ComposeError({ code: "invalidDocument", reason: issue }));
};

export const StampFieldsSchema = Schema.Struct({
  role: Schema.optional(Label),
  reason: Schema.optional(Label),
  location: Schema.optional(Label),
});
export type StampFields = typeof StampFieldsSchema.Type;

export const StampDataSchema = Schema.Struct({
  ...StampFactsSchema.fields,
  ...StampFieldsSchema.fields,
  timeZone: Schema.optional(StampTimeZone),
});
export type StampData = typeof StampDataSchema.Type;

const artBase = {
  layout: "horizontal",
  fields: ["name", "document", "role", "time", "icpBrasil"],
  frame: "line",
  mark: "none",
} satisfies StampConfig;

export const stampPresets = {
  classic: {
    layout: "horizontal",
    fields: ["name", "document", "role", "time", "issuer", "icpBrasil", "verification"],
    mark: "bar",
    frame: "card",
  },
  manuscript: {
    layout: "vertical",
    fields: ["name", "document", "time", "icpBrasil"],
    handwriting: { kind: "typed", font: "Sacramento" },
    frame: "none",
    mark: "none",
    colors: { ink: "#14213d", accent: "#14213d", muted: "#56607a" },
  },
  seal: {
    layout: "horizontal",
    fields: ["name", "role", "document", "time", "issuer", "verification"],
    mark: "seal",
    frame: "line",
    fontFamily: "Plex Serif",
    colors: { ink: "#101418", accent: "#0b6e4f", muted: "#55606a", line: "#0b6e4f" },
  },
  compact: {
    layout: "compact",
    fields: ["name", "document", "time", "icpBrasil"],
    mark: "bar",
    frame: "line",
  },
  chapada: {
    ...artBase,
    art: { style: "chapada" },
    colors: { ink: "#1c1410", accent: "#b4532a", muted: "#6b5a50", line: "#d9b9a6" },
  },
  horizon: {
    ...artBase,
    art: { style: "horizon", second: "#f0642d" },
    fontFamily: "Geist",
    colors: { ink: "#101a2c", accent: "#1f4fa3", muted: "#55617a", line: "#b9c6e2" },
  },
  scanline: {
    ...artBase,
    art: { style: "scanline" },
    fontFamily: "Geist",
    colors: { ink: "#0d1512", accent: "#0b6e4f", muted: "#4f615a", line: "#a9cdbf" },
  },
  stipple: {
    ...artBase,
    art: { style: "stipple", second: "#f0642d" },
    fontFamily: "Plex Serif",
    colors: { ink: "#17131f", accent: "#4a2f8f", muted: "#5d5670", line: "#c9bfe4" },
  },
  riso: {
    ...artBase,
    art: { style: "riso", second: "#f2b100" },
    fontFamily: "Geist",
    colors: { ink: "#1a1014", accent: "#d0284f", muted: "#6a5258", line: "#efb9c6" },
  },
  bitmap: {
    ...artBase,
    art: { style: "bitmap" },
    fontFamily: "Geist",
    colors: { ink: "#101010", accent: "#1c1c1c", muted: "#555555", line: "#bdbdbd" },
  },
  ascii: {
    ...artBase,
    art: { style: "ascii" },
    colors: { ink: "#0f1720", accent: "#0f5c8a", muted: "#516170", line: "#b3cfe0" },
  },
  portrait: {
    ...artBase,
    art: { style: "portrait" },
    colors: { ink: "#141a22", accent: "#22507a", muted: "#566575", line: "#b8cadb" },
  },
  guilloche: {
    ...artBase,
    art: { style: "guilloche", second: "#b08a2e" },
    fontFamily: "Plex Serif",
    colors: { ink: "#12201a", accent: "#14603f", muted: "#506158", line: "#a9cbb9" },
  },
} satisfies Record<StampPreset, StampConfig>;

export const stampConfig = (
  stamp: StampConfig | StampPreset,
  overrides?: Partial<StampConfig>,
): StampConfig => {
  const base: StampConfig =
    typeof stamp === "string" ? { ...stampPresets[stamp], preset: stamp } : stamp;
  if (overrides === undefined) return base;
  return {
    ...base,
    ...overrides,
    ...(overrides.colors === undefined ? {} : { colors: { ...base.colors, ...overrides.colors } }),
  };
};

export const RUBRIC_SIZE = { width: 46, height: 22 } satisfies StampSize;

export type StampSize = { readonly width: number; readonly height: number };

const natural = (layout: StampLayout): StampSize =>
  Match.value(layout).pipe(
    Match.when("horizontal", () => ({ width: 232, height: 80 })),
    Match.when("vertical", () => ({ width: 176, height: 112 })),
    Match.when("compact", () => ({ width: 168, height: 48 })),
    Match.when("rubric", () => ({ width: 92, height: 44 })),
    Match.exhaustive,
  );

export const stampSize = (config: Pick<StampConfig, "layout" | "width" | "aspect">): StampSize => {
  const base = natural(config.layout);
  const width = config.width ?? base.width;
  const aspect = config.aspect ?? base.width / base.height;
  return { width, height: Math.round((width / aspect) * 100) / 100 };
};

export const splitName = (text: string): readonly string[] => {
  const words = text.split(" ");
  if (words.length < 2) return [text];
  const cuts = words.slice(1).map((_, index) => {
    const head = words.slice(0, index + 1).join(" ");
    const tail = words.slice(index + 1).join(" ");
    return { head, tail, longest: Math.max(head.length, tail.length) };
  });
  const best = cuts.reduce((least, cut) => (cut.longest < least.longest ? cut : least));
  return [best.head, best.tail];
};

export type StampLine = {
  readonly field: StampField;
  readonly text: string;
  readonly size: number;
  readonly color: string;
  readonly weight?: number;
  readonly href?: string;
};

export const stampLines = (config: StampConfig, data: StampData): readonly StampLine[] => {
  const colors = stampColors(config.colors);
  const compact = config.layout === "compact";
  const detail = compact ? 5.6 : stampType.detail;
  const fine = compact ? 4.8 : 5.3;
  const url = config.verificationUrl ?? "https://validar.iti.gov.br";
  const role = config.role ?? data.role;
  const separate = config.fields.includes("organization");
  const organization = stampText(data.organization ?? "");
  const organizationLines: ReadonlyArray<StampLine> =
    organization === ""
      ? []
      : [{ field: "organization", text: organization, size: detail, color: colors.ink }];
  const build = (field: StampField): ReadonlyArray<StampLine> =>
    Match.value(field).pipe(
      Match.when("name", () => [
        {
          field,
          text: stampText(data.name),
          size: compact ? 7.6 : stampType.name,
          color: colors.ink,
          weight: 600,
        },
      ]),
      Match.when("document", (): ReadonlyArray<StampLine> => [
        ...(data.document === undefined || data.document === ""
          ? []
          : [{ field, text: data.document, size: detail, color: colors.ink }]),
        ...(separate ? [] : organizationLines),
      ]),
      Match.when("organization", () => organizationLines),
      Match.when("role", () =>
        role === undefined || stampText(role) === ""
          ? []
          : [{ field, text: stampText(role), size: detail, color: colors.accent, weight: 500 }],
      ),
      Match.when("time", () => [
        {
          field,
          text: `Assinado em ${stampTime(data.signedAt, data.timeZone ?? config.timeZone)}`,
          size: detail,
          color: colors.ink,
        },
      ]),
      Match.when("reason", () =>
        data.reason === undefined || stampText(data.reason) === ""
          ? []
          : [
              {
                field,
                text: `Motivo: ${stampText(data.reason)}`,
                size: detail,
                color: colors.muted,
              },
            ],
      ),
      Match.when("location", () =>
        data.location === undefined || stampText(data.location) === ""
          ? []
          : [
              {
                field,
                text: `Local: ${stampText(data.location)}`,
                size: detail,
                color: colors.muted,
              },
            ],
      ),
      Match.when("issuer", () =>
        stampText(data.issuer) === ""
          ? []
          : [
              {
                field,
                text: `Certificado emitido por ${stampText(data.issuer)}`,
                size: detail,
                color: colors.muted,
              },
            ],
      ),
      Match.when("icpBrasil", () => [
        {
          field,
          text:
            data.level === "icpBrasil"
              ? "ICP-Brasil · MP 2.200-2/2001 · Lei 14.063/2020"
              : "Assinatura eletrônica",
          size: fine,
          color: colors.muted,
        },
      ]),
      Match.when("verification", () => [
        {
          field,
          text: `Verifique em ${url.replace(/^https:\/\//, "").replace(/\/$/, "")}`,
          size: detail,
          color: colors.accent,
          href: url,
        },
      ]),
      Match.exhaustive,
    );
  return config.fields.flatMap(build);
};

const simplify = (points: StampStroke, limit: number): StampStroke => {
  if (points.length <= limit) return points;
  const step = (points.length - 1) / (limit - 1);
  return Array.from({ length: limit }, (_, index) => {
    const point = points[Math.round(index * step)];
    return point ?? points[0] ?? [0, 0];
  });
};

const smooth = (points: StampStroke): ReadonlyArray<readonly [number, number]> => {
  const out: Array<readonly [number, number]> = [];
  const at = (index: number) => points[Math.max(0, Math.min(points.length - 1, index))] ?? [0, 0];
  for (let index = 0; index < points.length - 1; index += 1) {
    const [p0, p1, p2, p3] = [at(index - 1), at(index), at(index + 1), at(index + 2)];
    for (let step = 0; step < 4; step += 1) {
      const t = step / 4;
      const blend = (a: number, b: number, c: number, d: number) =>
        0.5 *
        (2 * b +
          (c - a) * t +
          (2 * a - 5 * b + 4 * c - d) * t * t +
          (3 * b - a - 3 * c + d) * t ** 3);
      out.push([blend(p0[0], p1[0], p2[0], p3[0]), blend(p0[1], p1[1], p2[1], p3[1])]);
    }
  }
  out.push(at(points.length - 1));
  return out;
};

export const handwritingPath = (
  strokes: ReadonlyArray<StampStroke>,
  width: number,
  height: number,
): ReadonlyArray<PathCommand> => {
  const all = strokes.flat();
  const xs = all.map(([x]) => x);
  const ys = all.map(([, y]) => y);
  const [left, top] = [Math.min(...xs), Math.min(...ys)];
  const spanX = Math.max(Math.max(...xs) - left, 1e-6);
  const spanY = Math.max(Math.max(...ys) - top, 1e-6);
  const pen = Math.max(0.45, Math.min(1.15, height * 0.032));
  const inner = [Math.max(width - pen * 2, 1), Math.max(height - pen * 2, 1)];
  const scale = Math.min((inner[0] ?? 1) / spanX, (inner[1] ?? 1) / spanY);
  const dx = (width - spanX * scale) / 2;
  const dy = (height - spanY * scale) / 2;
  const budget = Math.max(8, Math.floor(180 / strokes.length));
  const commands: PathCommand[] = [];
  for (const stroke of strokes) {
    const curve = smooth(
      simplify(stroke, budget).map(([x, y]) => [(x - left) * scale + dx, (y - top) * scale + dy]),
    );
    const sides = curve.map(([x, y], index): Record<"near" | "far", readonly [number, number]> => {
      const [ax, ay] = curve[Math.max(0, index - 1)] ?? [x, y];
      const [bx, by] = curve[Math.min(curve.length - 1, index + 1)] ?? [x, y];
      const length = Math.hypot(bx - ax, by - ay) || 1;
      const t = curve.length === 1 ? 0.5 : index / (curve.length - 1);
      const half = pen * (0.3 + 0.7 * Math.sqrt(Math.sin(Math.PI * t)));
      const [nx, ny] = [(-(by - ay) / length) * half, ((bx - ax) / length) * half];
      return { near: [x + nx, y + ny], far: [x - nx, y - ny] };
    });
    const ring = [...sides.map(({ near }) => near), ...sides.map(({ far }) => far).reverse()];
    ring.forEach(([x, y], index) =>
      commands.push({
        kind: index === 0 ? "move" : "line",
        point: [Math.max(0, Math.min(width, x)), Math.max(0, Math.min(height, y))],
      }),
    );
    commands.push({ kind: "close" });
  }
  return commands;
};

const stampCopy = {
  ...artCopy,
  classic: presetCopy(
    "Clássico",
    "Classic",
    "Cartão com barra lateral e dados da assinatura.",
    "A card with a side bar and signature details.",
  ),
  manuscript: presetCopy(
    "Manuscrito",
    "Handwritten",
    "Nome em letra cursiva acima dos dados.",
    "A cursive name above the signing details.",
  ),
  seal: presetCopy("Selo", "Seal", "Selo com tipografia serifada.", "A seal with serif lettering."),
  compact: presetCopy(
    "Compacto",
    "Compact",
    "Dados essenciais em pouco espaço.",
    "Essential details for small spaces.",
  ),
  portrait: presetCopy(
    "Retrato",
    "Portrait",
    "Retrato ao lado dos dados da assinatura.",
    "A portrait beside the signature details.",
  ),
  guilloche: presetCopy(
    "Guilhochê",
    "Guilloche",
    "Linhas finas entrelaçadas.",
    "Fine interlaced curves.",
  ),
};

export const STAMP_CATALOG: ReadonlyArray<PresetEntry<StampPreset>> = StampPreset.literals.map(
  (id) => ({
    id,
    group: Schema.is(StampArtStyle)(id) ? "art" : "classic",
    ...stampCopy[id],
  }),
);
