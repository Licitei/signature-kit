import { cellNoise, fractalNoise, noiseProfile, PixelGrid, RuleLine } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  brief,
  EDGE,
  Footer,
  FULL,
  inks,
  INNER,
  LegalName,
  Lines,
  Meta,
  MONO,
  Plate,
  Poster,
  put,
  Running,
  SIDE,
  Tagline,
  TALL,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const horizon = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const pitch = 4;
  const columns = Math.floor(FULL / pitch);
  const tones = [
    mixColor(ink.primary, WHITE, 0.62),
    ink.second,
    mixColor(ink.primary, WHITE, 0.3),
    ink.primary,
    ink.night,
    ink.second,
    mixColor(ink.second, WHITE, 0.5),
  ];
  const scene = (rows: number, sun: number) => {
    const ridge = (seed: number, lift: number, reach: number, swing: number) =>
      noiseProfile({ count: columns, levels: rows, seed, lift, reach, swing });
    const far = ridge(7, 0.5, 40, 1.15);
    const mid = ridge(23, 0.36, 22, 1.3);
    const near = ridge(31, 0.2, 13, 1.1);
    const top = (heights: ReadonlyArray<number>, column: number) =>
      rows - Math.max(1, heights[column] ?? 0);
    const tone = (column: number, row: number) => {
      const grain = cellNoise(column, row, 3);
      const patch = fractalNoise(column / 8, row / 5, 5, 3);
      if (row >= top(near, column))
        return patch > 0.5 && grain < 0.7 ? 5 : patch > 0.44 && grain < 0.35 ? 6 : 4;
      if (row >= top(mid, column)) return patch < 0.42 && grain < 0.5 ? 5 : 3;
      if (row >= top(far, column)) return 2;
      if (Math.hypot(column - columns * 0.27, row - rows * 0.3) < sun) return 1;
      return grain < (row / rows) ** 2 * 0.8 ? 0 : -1;
    };
    return Lines(
      h,
      at(EDGE + (FULL - columns * pitch) / 2, TALL - EDGE - rows * pitch, FULL, rows * pitch),
      tones.flatMap((color, index) =>
        PixelGrid({
          columns,
          rows,
          pitch,
          color,
          lit: (column, row) => tone(column, row) === index,
        }),
      ),
    );
  };
  const dotted = (y: number) =>
    Lines(
      h,
      at(SIDE, y, INNER, 6),
      RuleLine({ length: INNER, color: ink.primary, weight: 2.6, style: "dotted", pitch }),
    );
  const shown = brief(brand.name);
  return {
    margins: [84, SIDE, EDGE + 15 * pitch + 10, SIDE],
    firstMargins: [198, SIDE, EDGE + 46 * pitch + 6, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          scene(46, 8.5),
          dotted(40),
          Plate(h, brand, WIDE - SIDE - 120, 54, 120, 26),
          Tagline(h, brand, {
            ...put(SIDE, 62, INNER - 140),
            ...MONO,
            fontSize: 7.5,
            letterSpacing: 0.4,
            color: "ink",
          }),
          h.view.style({ ...put(SIDE, 84, INNER), gap: 4 }).children(
            Poster(h, [shown], INNER, 80, { family: "Geist", letterSpacing: -2.4 }),
            LegalName(h, brand, shown, {
              ...MONO,
              fontSize: 7.5,
              fitSingleLine: true,
              fitMinScale: 0.5,
            }),
          ),
          dotted(182),
        ),
      ),
      h.background(
        h.layer(
          scene(15, 0),
          Running(h, brand, {
            ...put(SIDE, 46, INNER),
            ...MONO,
            color: "ink",
            fitSingleLine: true,
            fitMinScale: 0.45,
          }),
          dotted(60),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      h.footer.style({ margin: [10, 0, 0, 0], ...MONO }).children(Footer(h, brand)),
    ],
  };
};
