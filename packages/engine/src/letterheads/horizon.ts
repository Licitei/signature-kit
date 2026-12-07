import { noiseProfile, PixelGrid, RuleLine } from "../compose.js";
import type { Brand } from "../letterheads.js";
import { at, EDGE, Footer, FULL, inks, INNER, Lines, Meta, MONO, Plate, put, Running, SIDE, Tagline, TALL, Title, WIDE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const horizon = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const pitch = 3.4;
  const rows = 15;
  const columns = Math.floor(FULL / pitch);
  const far = noiseProfile({ count: columns, levels: rows, seed: 7, lift: 0.62, reach: 34 });
  const near = noiseProfile({ count: columns, levels: rows, seed: 19, lift: 0.4, reach: 20 });
  const top = (heights: ReadonlyArray<number>, column: number) =>
    rows - Math.max(1, heights[column] ?? 0);
  const grid = { columns, rows, pitch };
  const tall = rows * pitch;
  const ridge = Lines(h, at(EDGE + (FULL - columns * pitch) / 2, TALL - EDGE - tall, FULL, tall), [
    ...PixelGrid({
      ...grid,
      color: ink.soft,
      lit: (column, row) => row >= top(far, column) && row < top(near, column),
    }),
    ...PixelGrid({ ...grid, color: ink.primary, lit: (column, row) => row > top(near, column) + 1 }),
    ...PixelGrid({
      ...grid,
      color: ink.second,
      lit: (column, row) => row === top(near, column) || row === top(near, column) + 1,
    }),
  ]);
  const bottom = EDGE + tall + 12;
  return {
    margins: [84, SIDE, bottom, SIDE],
    firstMargins: [190, SIDE, bottom, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ridge,
          Lines(h, at(SIDE, 44, INNER, 6), RuleLine({ length: INNER, color: ink.primary, weight: 2.6, style: "dotted", pitch })),
          Title(h, brand, 40, INNER - 150, {
            ...put(SIDE, 64, INNER - 150),
            family: "Geist",
            letterSpacing: -1.3,
          }),
          Tagline(h, brand, { ...put(SIDE, 118, INNER - 150), ...MONO, fontSize: 8 }),
          Plate(h, brand, WIDE - SIDE - 130, 70, 130, 40),
          Lines(h, at(SIDE, 150, INNER, 6), RuleLine({ length: INNER, color: ink.primary, weight: 2.6, style: "dotted", pitch })),
        ),
      ),
      h.background(
        h.layer(
          ridge,
          Running(h, brand, { ...put(SIDE, 46, INNER), ...MONO, color: "ink" }),
          Lines(h, at(SIDE, 60, INNER, 6), RuleLine({ length: INNER, color: ink.primary, weight: 2.6, style: "dotted", pitch })),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      h.footer
        .style({ margin: [10, 0, 0, 0], ...MONO })
        .children(Footer(h, brand)),
    ],
  };
};
