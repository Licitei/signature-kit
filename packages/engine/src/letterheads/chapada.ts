import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  Bar,
  BLACK,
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
  WHITE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const chapada = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const sky = mixColor(ink.primary, BLACK, 0.34);
  const mid = mixColor(ink.primary, WHITE, 0.4);
  const tones = [sky, mid, WHITE];
  const cell = 1.3;
  const tall = 252;
  const foot = 122;
  const base = 58;
  const shown = brief(brand.name);
  const sky_ = at(EDGE, EDGE, FULL, tall);
  const dissolve = { fade: { angle: 90, from: 0.52, to: 0.96 } };
  const hero =
    artwork.photo === undefined
      ? [
          Art(h, sky_, {
            source: { kind: "linear", angle: 90 },
            palette: tones,
            cell,
            gamma: 1.25,
            ...dissolve,
          }),
          Art(h, at(EDGE, EDGE + tall * 0.42, FULL, tall * 0.58), {
            source: { kind: "noise", seed: 23, scale: 340, octaves: 5, bands: 5 },
            palette: [sky, WHITE],
            cell,
            contrast: 1.4,
            brightness: 0.2,
            knockout: true,
            fade: { angle: 90, from: 0.15, to: 0.8 },
          }),
          Art(h, sky_, {
            source: { kind: "radial", center: [0.76, 0.46], radius: 0.2 },
            palette: [ink.second, WHITE],
            cell,
            gamma: 4,
            contrast: 2,
            knockout: true,
          }),
        ]
      : [
          Art(h, sky_, { source: photoSource(artwork.photo), palette: tones, cell, ...dissolve }),
          artwork.highlights === undefined
            ? undefined
            : Art(h, sky_, {
                source: photoSource(artwork.highlights),
                palette: [ink.second, WHITE],
                cell,
                contrast: 0.6,
                knockout: true,
                ...dissolve,
              }),
        ];
  const ground = [
    Art(h, at(EDGE, footTop(foot), FULL, foot - base), {
      source: { kind: "linear", angle: 270 },
      palette: [sky, WHITE],
      cell,
      gamma: 2.2,
      knockout: true,
    }),
    Bar(h, { ...at(EDGE, footTop(base), FULL, base), background: sky }),
    Imprint(
      h,
      brand,
      put(SIDE, footTop(base) + 9, INNER),
      { color: WHITE },
      { color: mixColor(sky, WHITE, 0.72) },
    ),
  ];
  const top = tall - 44;
  return {
    margins: [86, SIDE, footMargin(foot), SIDE],
    firstMargins: [top + 138, SIDE, footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...hero,
          h.view
            .style({ ...put(SIDE, top, INNER), gap: 8 })
            .children(
              Poster(h, [shown], INNER, 84, { family: "Geist", color: sky, letterSpacing: -2.6 }),
              Byline(h, brand),
            ),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          Bar(h, { ...at(SIDE, 42, 22, 3), background: ink.second }),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE, 52, INNER), color: sky, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
