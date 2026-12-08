import { DotGrid, noiseProfile, PixelGrid } from "../compose.js";
import { brandPrimary, contrastRatio } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  EDGE,
  Foot,
  FULL,
  halves,
  headline,
  INNER,
  LegalName,
  Lines,
  Logo,
  Meta,
  photoSource,
  Poster,
  put,
  Running,
  SIDE,
  Tagline,
  WHITE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const cartridge = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const shell = brandPrimary(brand);
  const dark = "#1d1c1a";
  const type = contrastRatio(shell, WHITE) >= 3.2 ? WHITE : dark;
  const glass = "#d2cfc4";
  const pixel = 2.4;
  const screen = (x: number, y: number, width: number, height: number, bezel: number) => {
    const columns = Math.floor((width - bezel * 2) / pixel);
    const rows = Math.floor((height - bezel * 2) / pixel);
    const box = at(x + bezel, y + bezel, columns * pixel - 0.4, rows * pixel - 0.4);
    const far = noiseProfile({
      count: columns,
      levels: rows,
      seed: 5,
      lift: 0.5,
      reach: 30,
      swing: 1.1,
    });
    const near = noiseProfile({
      count: columns,
      levels: rows,
      seed: 11,
      lift: 0.24,
      reach: 16,
      swing: 0.9,
    });
    return [
      h.view.style({
        ...at(x, y, columns * pixel + bezel * 2, rows * pixel + bezel * 2),
        background: dark,
        borderRadius: bezel * 1.2,
      }),
      ...(artwork.photo === undefined
        ? [
            Art(h, box, {
              source: { kind: "linear", angle: 90 },
              palette: [dark, glass],
              method: "bayer4",
              cell: pixel,
              brightness: 0.3,
              contrast: -0.3,
            }),
            Art(h, box, {
              source: { kind: "radial", center: [0.7, 0.36], radius: (rows * 0.26) / columns },
              palette: [glass, dark],
              method: "bayer2",
              cell: pixel,
              contrast: 4,
              knockout: true,
            }),
            Lines(h, box, [
              ...PixelGrid({
                columns,
                rows,
                pitch: pixel,
                size: pixel,
                shape: "square",
                color: dark,
                lit: (column, row) => row >= rows - (far[column] ?? 0) && (column + row) % 2 === 0,
              }),
              ...PixelGrid({
                columns,
                rows,
                pitch: pixel,
                size: pixel,
                shape: "square",
                color: dark,
                lit: (column, row) => row >= rows - (near[column] ?? 0),
              }),
            ]),
          ]
        : [
            Art(h, box, {
              source: photoSource(artwork.photo),
              palette: [dark, glass],
              method: "atkinson",
              cell: pixel,
              contrast: 0.3,
              brightness: 0.05,
              gamma: 0.72,
            }),
          ]),
    ];
  };
  const tall = 372;
  const pad = 22;
  const inner = FULL - pad * 2;
  const shown = headline(brand.name);
  return {
    margins: [96, SIDE, 34, SIDE],
    firstMargins: [tall + EDGE + (shown === brand.name ? 56 : 76), SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          h.view.style({ ...at(EDGE, EDGE, FULL, tall), background: shell, borderRadius: 22 }),
          ...screen(EDGE + pad, EDGE + pad, inner, 222, 7),
          Poster(
            h,
            halves(shown),
            inner - 86,
            shown.includes(" ") ? 50 : 78,
            { family: "Geist", color: type, letterSpacing: -1.6, lineHeight: 0.96 },
            {
              ...at(EDGE + pad, EDGE + pad + 232, inner - 86, tall - pad * 2 - 232),
              justify: "end",
            },
          ),
          Lines(
            h,
            at(EDGE + FULL - pad - 58, EDGE + tall - pad - 44, 60, 46),
            DotGrid({ size: [60, 46], spacing: 9, radius: 2.4, color: type }),
          ),
          h.row
            .style({ ...put(SIDE, EDGE + tall + 10, INNER), gap: 12, align: "center" })
            .children(
              h.view
                .style({ basis: 1, grow: 1, gap: 2 })
                .children(
                  LegalName(h, brand, shown, { fontWeight: 600 }),
                  Tagline(h, brand, { fontSize: 9.5, color: "ink" }),
                ),
              brand.logo === undefined ? undefined : Logo(h, brand.logo, 120, 28),
            ),
        ),
      ),
      h.background(
        h.layer(
          h.view.style({ ...at(EDGE, EDGE, FULL, 50), background: shell, borderRadius: 14 }),
          ...screen(EDGE + FULL - 14 - 92, EDGE + 8, 92, 34, 3),
          h.view.style({ ...at(EDGE + pad, EDGE, FULL - 150, 50), justify: "center" }).children(
            Running(
              h,
              { ...brand, name: shown },
              {
                color: type,
                family: "Geist",
                fontWeight: 700,
                fontSize: 10.5,
                letterSpacing: 0.2,
                fitSingleLine: true,
                fitMinScale: 0.4,
              },
            ),
          ),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: dark, height: 1.4 }),
    ],
  };
};
