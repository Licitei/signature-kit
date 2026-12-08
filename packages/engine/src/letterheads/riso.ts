import { Misregister, RegistrationMarks } from "../compose.js";
import { contrastRatio } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  Bar,
  BLACK,
  EDGE,
  Foot,
  FULL,
  halves,
  headline,
  inks,
  INNER,
  LegalName,
  Lines,
  Meta,
  photoSource,
  Plate,
  put,
  SIDE,
  Tagline,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const riso = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const first = ink.primary;
  const second = ink.second;
  const tall = 262;
  const plate = (
    x: number,
    y: number,
    color: string,
    angle: number,
    tone: number,
    blend: boolean,
  ) =>
    Art(h, at(x, y, FULL - 10, tall), {
      source:
        artwork.photo === undefined
          ? { kind: "noise", seed: 9, scale: 300, octaves: 4 }
          : photoSource(artwork.photo),
      palette: [color, WHITE],
      method: "halftoneDots",
      cell: 1.2,
      period: 6.4,
      angle,
      brightness: artwork.photo === undefined ? tone + 0.16 : tone,
      contrast: artwork.photo === undefined ? 1 : 0.2,
      gamma: artwork.photo === undefined ? 1 : 0.6,
      knockout: true,
      ...(blend ? { blend: "multiply" } : {}),
    });
  const grain = (x: number, y: number, width: number, height: number) =>
    Art(h, at(x, y, width, height), {
      source: { kind: "linear" },
      palette: [WHITE, BLACK],
      method: "blueNoise",
      cell: 1.2,
      contrast: -1,
      brightness: 0.45,
      knockout: true,
    });
  const loose = (x: number, y: number, color: string) =>
    Bar(h, { ...at(x, y, 9, 9), background: color });
  const shown = headline(brand.name);
  const words = halves(upper(shown));
  const label = (
    line: string,
    x: number,
    y: number,
    width: number,
    colors: readonly [string, string],
  ) => {
    const size = Math.min(58, (width - 28) / (0.66 * line.length));
    const height = size * 1.22;
    return [
      h.layer(
        Bar(h, { ...at(x + 5, y + 5, width, height), background: colors[0] }),
        Bar(h, { ...at(x, y, width, height), background: colors[1] }),
      ),
      h.view
        .style({ ...at(x, y, width, height), justify: "center", padding: [0, 14, 0, 14] })
        .children(
          h.text
            .style({
              family: "Geist",
              fontWeight: 700,
              fontSize: size,
              lineHeight: 1,
              letterSpacing: -size * 0.03,
              color: contrastRatio(colors[1], WHITE) >= 2.6 ? WHITE : ink.night,
              fitSingleLine: true,
              fitMinScale: 0.2,
            })
            .children(line),
        ),
      height,
    ] satisfies [unknown, unknown, number];
  };
  const upperBox = label(words[0] ?? shown, EDGE + 14, 196, 464, [second, first]);
  const lowerBox =
    words[1] === undefined
      ? undefined
      : label(words[1], WIDE - EDGE - 14 - 464, 196 + upperBox[2] + 8, 464, [first, second]);
  const base = 196 + upperBox[2] + 8 + (lowerBox?.[2] ?? 0);
  return {
    margins: [92, SIDE, 34, SIDE],
    firstMargins: [base + (shown === brand.name ? 62 : 84), SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Lines(h, at(WIDE - EDGE - 250, EDGE, 250, 250), [
            { kind: "ellipse", center: [125, 125], radius: 125, paint: { fill: second } },
          ]),
          plate(EDGE, EDGE + 6, second, 75, 0.24, false),
          plate(EDGE + 10, EDGE, first, 15, 0.1, true),
          grain(EDGE, EDGE, FULL, tall + 6),
          Lines(
            h,
            at(EDGE + 6, EDGE + 6, FULL - 12, base + 26),
            RegistrationMarks({ size: [FULL - 12, base + 26], color: BLACK, arm: 6, ring: 3.2 }),
          ),
          upperBox[0],
          upperBox[1],
          lowerBox?.[0],
          lowerBox?.[1],
          loose(EDGE + 14 + 464 + 13, 196, first),
          loose(EDGE + 14 + 464 + 22, 205, second),
          loose(EDGE + 14 + 464 + 40, 196, second),
          loose(WIDE - EDGE - 14 - 464 - 22, base - 9, first),
          loose(WIDE - EDGE - 14 - 464 - 31, base - 18, second),
          loose(WIDE - EDGE - 14 - 464 - 49, base - 9, first),
          h.view
            .style({ ...put(SIDE, base + 22, INNER - 150), gap: 2 })
            .children(
              LegalName(h, brand, shown, { fontWeight: 600 }),
              Tagline(h, brand, { fontSize: 9.5, color: "ink" }),
            ),
          Plate(h, brand, WIDE - SIDE - 130, base + 18, 130, 30),
        ),
      ),
      h.background(
        h.layer(
          Lines(
            h,
            at(SIDE, 30, 266, 32),
            Misregister({ size: [260, 26], colors: [second, first], offset: [3, 3] }),
          ),
          h.text
            .style({
              ...put(SIDE + 10, 37.5, 240),
              family: "Geist",
              color: WHITE,
              fontWeight: 700,
              fontSize: 9.5,
              letterSpacing: 0.6,
              fitSingleLine: true,
              fitMinScale: 0.4,
            })
            .children(upper(shown)),
          loose(SIDE + 272, 30, second),
          loose(SIDE + 281, 39, first),
          loose(SIDE + 299, 30, first),
          Lines(h, at(WIDE - SIDE - 30, 28, 30, 30), [
            { kind: "ellipse", center: [15, 15], radius: 15, paint: { fill: second } },
            {
              kind: "ellipse",
              center: [9, 19],
              radius: 11,
              paint: { fill: first, blend: "multiply" },
            },
          ]),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: first, height: 1 }),
    ],
  };
};
