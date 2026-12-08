import type { Style } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  Bar,
  BLACK,
  brief,
  Byline,
  footMargin,
  footTop,
  Imprint,
  inks,
  photoSource,
  Poster,
  put,
  Running,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const gazette = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const left = 40;
  const wide = WIDE - left * 2;
  const shown = brief(brand.name);
  const strip = 34;
  const foot = strip + 62;
  const print = (box: Style) =>
    Art(h, box, {
      source:
        artwork.photo === undefined
          ? { kind: "noise", seed: 9, scale: 460, octaves: 4 }
          : photoSource(artwork.photo),
      palette: [
        mixColor(ink.primary, BLACK, 0.5),
        mixColor(ink.primary, WHITE, 0.3),
        mixColor(ink.primary, WHITE, 0.86),
      ],
      method: "bayer4",
      cell: 1.25,
      contrast: artwork.photo === undefined ? 0.7 : 0.2,
      brightness: artwork.photo === undefined ? 0 : 0.06,
      gamma: artwork.photo === undefined ? 1 : 0.72,
    });
  const rule = (y: number, height: number) =>
    Bar(h, { ...at(left, y, wide, height), background: ink.night });
  const ground = [
    rule(footTop(foot), 0.6),
    Imprint(h, brand, put(left, footTop(foot) + 10, wide)),
    print(at(left, footTop(strip), wide, strip)),
  ];
  return {
    margins: [86, 56, footMargin(foot), 56],
    firstMargins: [362, 56, footMargin(foot), 56],
    bands: [
      h.firstBackground(
        h.layer(
          rule(34, 4),
          rule(41, 0.6),
          Poster(
            h,
            [shown],
            wide,
            84,
            { family: "Plex Serif", color: ink.night, letterSpacing: -2, textAlign: "center" },
            put(left, 50, wide),
          ),
          rule(148, 0.6),
          Byline(h, brand, put(left, 156, wide), { family: "Plex Serif", fontSize: 11 }),
          print(at(left, 192, wide, 140)),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          rule(34, 4),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(left, 46, wide), family: "Plex Serif", color: ink.night, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
