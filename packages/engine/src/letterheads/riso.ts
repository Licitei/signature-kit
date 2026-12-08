import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  brief,
  Byline,
  EDGE,
  FULL,
  footMargin,
  footTop,
  halves,
  Imprint,
  inks,
  INNER,
  Poster,
  put,
  Running,
  SIDE,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const riso = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const shown = brief(brand.name);
  const foot = 96;
  const disc = (x: number, y: number, size: number, color: string, angle: number, cut = 0.5) =>
    Art(h, at(x, y, size, size * (cut + 0.5)), {
      source: { kind: "radial", center: [0.5, 0.5 / (cut + 0.5)], radius: 0.5 },
      palette: [color, WHITE],
      method: "halftoneDots",
      cell: 1.2,
      period: 6.4,
      angle,
      gamma: 0.34,
      contrast: 1.6,
      knockout: true,
      blend: "multiply",
    });
  const bar = (y: number, color: string, angle: number, turn: number) =>
    Art(h, at(EDGE + 2, y, FULL - 4, 30), {
      source: { kind: "linear", angle: turn },
      palette: [color, WHITE],
      method: "halftoneDots",
      cell: 1.2,
      period: 6.4,
      angle,
      gamma: 0.7,
      knockout: true,
      blend: "multiply",
    });
  const ground = [
    Imprint(h, brand, put(SIDE, footTop(foot), INNER)),
    bar(footTop(42), ink.primary, 15, 0),
    bar(footTop(34), ink.second, 75, 180),
  ];
  return {
    margins: [86, SIDE, footMargin(foot), SIDE],
    firstMargins: [346, SIDE, footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          disc(WIDE - EDGE - 330, EDGE, 330, ink.primary, 15),
          disc(WIDE - EDGE - 440, EDGE + 4, 190, ink.second, 75),
          h.view.style({ ...put(SIDE, 156, 380), gap: 14 }).children(
            Poster(h, halves(shown), 380, 62, {
              family: "Geist",
              color: ink.night,
              letterSpacing: -2.2,
            }),
            Byline(h, brand),
          ),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          disc(SIDE - 4, 30, 26, ink.primary, 15),
          disc(SIDE + 10, 34, 20, ink.second, 75),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE + 42, 41, 300), color: ink.night, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
