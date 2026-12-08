import type { DitherArt, Style } from "../compose.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  brief,
  Byline,
  EDGE,
  footMargin,
  footTop,
  FULL,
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

export const stipple = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const shown = brief(brand.name);
  const drift = 54;
  const foot = drift + 52;
  const dust = (box: Style, source: DitherArt["source"], color: string, gamma: number) =>
    Art(h, box, {
      source,
      palette: [color, WHITE],
      method: "blueNoise",
      cell: 1.3,
      gamma,
      knockout: true,
      blend: "multiply",
    });
  const cloud = (x: number, y: number, size: number, color: string, gamma: number) =>
    dust(at(x, y, size, size), { kind: "radial", center: [0.5, 0.5], radius: 0.5 }, color, gamma);
  const ground = [
    Imprint(h, brand, put(SIDE, footTop(foot), INNER)),
    dust(at(EDGE, footTop(drift), FULL, drift), { kind: "linear", angle: 270 }, ink.primary, 1.9),
  ];
  return {
    margins: [86, SIDE, footMargin(foot), SIDE],
    firstMargins: [340, SIDE, footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          cloud(WIDE - EDGE - 290, EDGE, 290, ink.primary, 0.5),
          cloud(WIDE - EDGE - 340, EDGE + 60, 110, ink.second, 0.62),
          h.view.style({ ...put(SIDE, 196, INNER), gap: 12 }).children(
            Poster(h, [shown], INNER, 76, {
              family: "Plex Serif",
              fontWeight: 600,
              color: ink.night,
              letterSpacing: -1.6,
            }),
            Byline(h, brand),
          ),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          cloud(SIDE - 6, 30, 30, ink.primary, 0.5),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE + 32, 41, INNER - 32), color: ink.night, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
