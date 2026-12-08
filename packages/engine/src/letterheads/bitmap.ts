import type { Style } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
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
  photoSource,
  Poster,
  put,
  Running,
  SIDE,
  upper,
  WHITE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const bitmap = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const cell = 2;
  const wide = Math.floor(FULL / cell) * cell;
  const left = EDGE + (FULL - wide) / 2;
  const shown = brief(brand.name);
  const tall = 204;
  const slab = 306;
  const base = 58;
  const rise = 64;
  const foot = base + rise;
  const veil = (box: Style, angle: number) =>
    Art(h, box, {
      source: { kind: "linear", angle },
      palette: [ink.primary, WHITE],
      method: "bayer4",
      cell,
      contrast: 1,
      knockout: true,
    });
  const ground = [
    veil(at(left, footTop(foot), wide, rise), 270),
    Bar(h, { ...at(left, footTop(base) - 1, wide, base + 1), background: ink.primary }),
    Imprint(
      h,
      brand,
      put(SIDE, footTop(base) + 9, INNER),
      { color: WHITE },
      { color: mixColor(ink.primary, WHITE, 0.76) },
    ),
  ];
  return {
    margins: [86, SIDE, footMargin(foot), SIDE],
    firstMargins: [EDGE + slab + 74, SIDE, footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Bar(h, { ...at(left, EDGE + tall - 1, wide, slab - tall + 1), background: ink.primary }),
          Art(h, at(left, EDGE, wide, tall), {
            source:
              artwork.photo === undefined
                ? { kind: "noise", seed: 14, scale: 420, octaves: 5 }
                : photoSource(artwork.photo),
            palette: [ink.primary, WHITE],
            method: "bayer4",
            cell,
            contrast: artwork.photo === undefined ? 1.1 : 0.35,
            brightness: artwork.photo === undefined ? -0.06 : 0.1,
            gamma: artwork.photo === undefined ? 1 : 0.8,
          }),
          veil(at(left, EDGE + tall - 120, wide, 120), 270),
          Poster(
            h,
            [upper(shown)],
            wide - 36,
            92,
            { family: "Geist", color: WHITE, letterSpacing: -2.4 },
            { ...at(left + 18, EDGE + slab - 112, wide - 36, 100), justify: "end" },
          ),
          Byline(h, brand, put(SIDE, EDGE + slab + 22, INNER)),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          Bar(h, { ...at(SIDE, 38, 14, 14), background: ink.primary }),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE + 24, 41, INNER - 24), color: ink.primary, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
