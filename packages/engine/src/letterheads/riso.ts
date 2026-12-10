import type { DitherArt } from "../compose.js";
import type { Brand } from "../letterheads.js";
import {
  brief,
  Disc,
  halves,
  Imprint,
  inks,
  INNER,
  Poster,
  put,
  Running,
  sheet,
  SIDE,
  TALL,
  Tagline,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, ArtZone, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

const DOME = 90;

export const risoZone = (_brand: Brand): ArtZone => ({ hero: 330, foot: DOME + 44 });

export const riso = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const page = sheet(artwork.inset);
  const shown = brief(brand.name);
  const dome = DOME;
  const { hero, foot } = risoZone(brand);
  const print = (color: string, angle: number): Omit<DitherArt, "source"> => ({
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
  const ground = [
    Disc(h, page, [WIDE * 0.3, TALL + 8], 8 + dome, print(ink.primary, 15)),
    Disc(h, page, [WIDE * 0.46, TALL + 14], 14 + dome * 0.7, print(ink.second, 75)),
    Imprint(h, brand, put(SIDE, page.textTop(foot), INNER)),
  ];
  return {
    margins: [86, SIDE, page.footMargin(foot), SIDE],
    firstMargins: [hero, SIDE, page.footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Disc(h, page, [WIDE - 150, 10], 196, print(ink.primary, 15)),
          Disc(h, page, [WIDE - 330, -8], 124, print(ink.second, 75)),
          h.view.style({ ...put(SIDE, 168, 380), gap: 14 }).children(
            Poster(h, halves(shown), 380, 60, {
              family: "Geist",
              color: ink.night,
              letterSpacing: -2.2,
            }),
            Tagline(h, brand, { fontSize: 10.5 }),
          ),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          Disc(h, page, [WIDE - SIDE - 16, -6], 52, print(ink.primary, 15)),
          Disc(h, page, [WIDE - SIDE - 66, -14], 40, print(ink.second, 75)),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE, 41, 300), color: ink.night, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
