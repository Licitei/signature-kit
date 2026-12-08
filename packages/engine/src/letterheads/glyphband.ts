import type { Style } from "../compose.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  Bar,
  brief,
  EDGE,
  Foot,
  FULL,
  inks,
  INNER,
  Meta,
  Mosaic,
  Plate,
  put,
  Running,
  SIDE,
  Tagline,
  TALL,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const glyphband = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const serif = { family: "Plex Serif" } satisfies Style;
  const shown = brand.name.length > 40 ? brief(brand.name) : brand.name;
  const rise = 11;
  const band = (y: number, rows: number, seed: number) => [
    Bar(h, { ...at(EDGE, y, FULL, rows * rise + 6), background: ink.pale }),
    Mosaic(h, at(EDGE + 3, y + 3, FULL - 6, rows * rise), {
      source: { kind: "noise", seed, scale: 46, octaves: 3 },
      marks: { kind: "characters", ramp: "§§§¶¶¶//////////", family: "Plex Mono", fontWeight: 400 },
      palette: [
        ink.deep,
        ink.primary,
        ink.primary,
        ink.soft,
        ink.soft,
        ink.soft,
        ink.soft,
        ink.soft,
      ],
      size: 9,
      pitch: [8.42, rise],
      contrast: 0.9,
    }),
  ];
  const foot = band(TALL - EDGE - rise - 6, 1, 23);
  return {
    margins: [86, SIDE, EDGE + rise + 18, SIDE],
    firstMargins: [352, SIDE, EDGE + rise + 18, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...band(EDGE, 15, 11),
          ...foot,
          h.view.style({ ...at(SIDE, 196, INNER, 108), justify: "end" }).children(
            h.text
              .style({
                ...serif,
                fontWeight: 600,
                fontSize: Math.min(54, (INNER * 1.6) / (0.5 * shown.length)),
                lineHeight: 1.04,
                letterSpacing: -1.2,
                color: "ink",
              })
              .children(shown),
          ),
          Tagline(h, brand, { ...put(SIDE, 310, INNER - 150), ...serif, fontSize: 10 }),
          Plate(h, brand, WIDE - SIDE - 130, 304, 130, 22),
          Bar(h, { ...at(SIDE, 330, INNER, 1.6), background: ink.deep }),
          Bar(h, { ...at(SIDE, 333.4, INNER, 0.4), background: ink.deep }),
        ),
      ),
      h.background(
        h.layer(
          ...band(EDGE, 3, 5),
          ...foot,
          Running(h, brand, { ...put(SIDE, 62, INNER), ...serif, color: ink.deep }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, serif)),
      Foot(h, brand, serif, { background: ink.deep, height: 0.8 }),
    ],
  };
};
