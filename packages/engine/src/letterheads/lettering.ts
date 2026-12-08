import { brandPrimary, contrastRatio, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  Bar,
  BLACK,
  brief,
  Caption,
  EDGE,
  Foot,
  FULL,
  inks,
  Logo,
  Meta,
  MONO,
  Mosaic,
  put,
  Running,
  SIDE,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const lettering = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const night = mixColor(ink.night, BLACK, 0.45);
  const lift = [0, 0.3, 0.5, 0.65].map((amount) => mixColor(brandPrimary(brand), WHITE, amount));
  const bright =
    [brandPrimary(brand), brand.colors?.secondary ?? WHITE, ...lift].find(
      (color) => color !== WHITE && contrastRatio(color, night) >= 5.5,
    ) ?? WHITE;
  const [head = "", ...tail] = upper(brief(brand.name)).split(" ");
  const lines = tail.length === 0 ? [head] : [head, tail.join(" ")];
  const wide = FULL - 44;
  const rise = (text: string) => Math.min(132, wide / (text.length * 0.93));
  const letters = [...new Set(lines.join("").replace(/[^\p{L}\p{N}]/gu, ""))].join("");
  const field = (height: number, seed: number, inset: number) => [
    Bar(h, { ...at(EDGE, EDGE, FULL, height), background: night }),
    Mosaic(h, at(EDGE + 6, EDGE + 5 + inset, FULL - 12, height - 10 - inset * 2), {
      source: { kind: "noise", seed, scale: 90, octaves: 3 },
      marks: {
        kind: "characters",
        ramp: `${letters}==++--····        `,
        family: "Plex Mono",
        fontWeight: 700,
      },
      palette: [
        mixColor(bright, night, 0.55),
        mixColor(bright, night, 0.68),
        mixColor(bright, night, 0.78),
      ],
      size: 6.2,
      pitch: [7.4, 8.6],
      contrast: 1.4,
      dither: true,
    }),
  ];
  const hatched = (text: string, y: number, height: number) =>
    Art(h, at(EDGE + 22, y, wide, height), {
      source: { kind: "text", text, family: "Geist", fontWeight: 700 },
      palette: [bright, night],
      method: "halftoneLines",
      cell: 1.15,
      period: 4,
      angle: 90,
      brightness: 0.3,
      knockout: true,
    });
  const first = rise(lines[0] ?? "");
  const second = lines[1] === undefined ? 0 : rise(lines[1]) + 18;
  const tall = 46 + first + second + 44;
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [EDGE + tall + 22, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...field(tall, 5, 30),
          Caption(h, {
            ...put(EDGE + 22, EDGE + 18, wide),
            color: bright,
            fontSize: 7,
            letterSpacing: 1.4,
            fitSingleLine: true,
            fitMinScale: 0.4,
          }).children(`[ ${upper(brand.tagline ?? brand.name)} ]`),
          hatched(lines[0] ?? "", EDGE + 46, first),
          lines[1] === undefined
            ? undefined
            : hatched(lines[1], EDGE + 46 + first + 18, second - 18),
          Caption(h, {
            ...put(EDGE + 22, EDGE + tall - 26, wide - (brand.logo === undefined ? 0 : 130)),
            color: bright,
            fontSize: 7,
            letterSpacing: 1.4,
            fitSingleLine: true,
            fitMinScale: 0.4,
          }).children(upper(brand.name)),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(WIDE - EDGE - 22 - 112, EDGE + tall - 40, 112, 28),
                  background: WHITE,
                  padding: 4,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, 104, 20)),
        ),
      ),
      h.background(
        h.layer(
          ...field(44, 9, 0),
          h.view
            .style({
              ...at(EDGE + 6, EDGE + 12, 248, 20),
              background: night,
              justify: "center",
              padding: [0, 8, 0, 8],
            })
            .children(
              Running(h, brand, { ...MONO, color: bright, fitSingleLine: true, fitMinScale: 0.4 }),
            ),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      Foot(h, brand, MONO, { background: night, height: 1.4 }),
    ],
  };
};
