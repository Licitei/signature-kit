import { PixelGrid, noiseProfile } from "../compose.js";
import { brandHeading, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  brief,
  Imprint,
  inks,
  INNER,
  Lines,
  Poster,
  put,
  Running,
  sheet,
  SIDE,
  Tagline,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, ArtZone, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

const PITCH = 4;
const ROWS = 22;

export const horizonZone = (_brand: Brand): ArtZone => ({ hero: 262, foot: ROWS * PITCH + 40 });

export const horizon = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const page = sheet(artwork.inset);
  const pitch = PITCH;
  const columns = Math.floor(page.wide / pitch);
  const rows = ROWS;
  const rise = rows * pitch;
  const { hero, foot } = horizonZone(brand);
  const shown = brief(brand.name);
  const swell = (column: number) =>
    Math.sqrt(Math.max(0, 1 - ((column + 0.5 - columns / 2) / (columns * 0.54)) ** 2));
  const ridge = (seed: number, lift: number, reach: number, swing: number) =>
    noiseProfile({ count: columns, levels: rows, seed, lift, reach, swing }).map((height, column) =>
      Math.round(height * swell(column)),
    );
  const ranges = [
    { heights: ridge(7, 0.78, 44, 1.2), color: mixColor(ink.primary, WHITE, 0.66) },
    { heights: ridge(23, 0.54, 24, 1.3), color: mixColor(ink.primary, WHITE, 0.2) },
    { heights: ridge(31, 0.28, 14, 1.1), color: ink.night },
  ];
  const layer = (column: number, row: number) =>
    ranges.reduce(
      (found, { heights }, index) => (row >= rows - (heights[column] ?? 0) ? index : found),
      -1,
    );
  const range = [
    Lines(
      h,
      at(page.edge + (page.wide - columns * pitch) / 2, page.footTop(rise), columns * pitch, rise),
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
    Imprint(h, brand, put(SIDE, page.textTop(foot), INNER)),
  ];
  const sun = (x: number, radius: number) =>
    Lines(
      h,
      at(x - radius * pitch, page.edge, radius * 2 * pitch, radius * pitch),
      PixelGrid({
        columns: radius * 2,
        rows: radius,
        pitch,
        color: ink.second,
        lit: (column, row) => Math.hypot(column - radius + 0.5, row + 0.5) < radius,
      }),
    );
  return {
    margins: [86, SIDE, page.footMargin(foot), SIDE],
    firstMargins: [hero, SIDE, page.footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          sun(WIDE - SIDE - 92, 27),
          h.view.style({ ...put(SIDE, 132, INNER), gap: 10 }).children(
            Poster(h, [shown], INNER, 76, {
              family: brandHeading(brand),
              color: ink.night,
              letterSpacing: -2.2,
            }),
            Tagline(h, brand, { fontSize: 10.5 }),
          ),
          ...range,
        ),
      ),
      h.background(
        h.layer(
          sun(WIDE - SIDE - 28, 7),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE, 44, INNER - 80), color: ink.night, fontWeight: 700 },
          ),
          ...range,
        ),
      ),
    ],
  };
};
