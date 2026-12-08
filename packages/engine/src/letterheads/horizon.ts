import { PixelGrid, noiseProfile } from "../compose.js";
import { brandHeading, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  Bar,
  brief,
  Byline,
  EDGE,
  footMargin,
  footTop,
  FULL,
  Imprint,
  inks,
  INNER,
  Lines,
  Poster,
  put,
  Running,
  SIDE,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const horizon = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const pitch = 4;
  const columns = Math.floor(FULL / pitch);
  const rows = 22;
  const base = 58;
  const foot = base + rows * pitch;
  const shown = brief(brand.name);
  const ridge = (seed: number, lift: number, reach: number, swing: number) =>
    noiseProfile({ count: columns, levels: rows, seed, lift, reach, swing });
  const ranges = [
    { heights: ridge(7, 0.62, 44, 1.2), color: mixColor(ink.primary, WHITE, 0.66) },
    { heights: ridge(23, 0.42, 24, 1.3), color: mixColor(ink.primary, WHITE, 0.2) },
    { heights: ridge(31, 0.2, 14, 1.1), color: ink.night },
  ];
  const layer = (column: number, row: number) =>
    ranges.reduce(
      (found, { heights }, index) =>
        row >= rows - Math.max(1, heights[column] ?? 0) ? index : found,
      -1,
    );
  const range = [
    Lines(
      h,
      at(EDGE + (FULL - columns * pitch) / 2, footTop(foot), columns * pitch, rows * pitch),
      ranges.flatMap(({ color }, index) =>
        PixelGrid({
          columns,
          rows,
          pitch,
          color,
          lit: (column, row) => layer(column, row) === index,
        }),
      ),
    ),
    Bar(h, { ...at(EDGE, footTop(base) - 1, FULL, base + 1), background: ink.night }),
    Imprint(
      h,
      brand,
      put(SIDE, footTop(base) + 9, INNER),
      { color: WHITE },
      { color: mixColor(ink.night, WHITE, 0.7) },
    ),
  ];
  const sun = (x: number, y: number, radius: number) =>
    Lines(
      h,
      at(x, y, radius * 2 * pitch, radius * 2 * pitch),
      PixelGrid({
        columns: radius * 2,
        rows: radius * 2,
        pitch,
        color: ink.second,
        lit: (column, row) => Math.hypot(column - radius + 0.5, row - radius + 0.5) < radius,
      }),
    );
  return {
    margins: [86, SIDE, footMargin(foot), SIDE],
    firstMargins: [272, SIDE, footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          sun(WIDE - SIDE - 30 * pitch + 12, 34, 15),
          h.view.style({ ...put(SIDE, 122, INNER), gap: 10 }).children(
            Poster(h, [shown], INNER, 80, {
              family: brandHeading(brand),
              color: ink.night,
              letterSpacing: -2.2,
            }),
            Byline(h, brand),
          ),
          ...range,
        ),
      ),
      h.background(
        h.layer(
          sun(SIDE, 40, 2),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE + 24, 44, INNER - 24), color: ink.night, fontWeight: 700 },
          ),
          ...range,
        ),
      ),
    ],
  };
};
