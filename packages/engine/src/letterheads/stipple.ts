import type { DitherArt } from "../compose.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  brief,
  Disc,
  Imprint,
  inks,
  INNER,
  moon,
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

const DOME = 84;

export const stippleZone = (_brand: Brand): ArtZone => ({ hero: 318, foot: DOME + 44 });

export const stipple = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const page = sheet(artwork.inset);
  const shown = brief(brand.name);
  const dome = DOME;
  const { hero, foot } = stippleZone(brand);
  const dust = (color: string, gamma: number): Omit<DitherArt, "source"> => ({
    palette: [color, WHITE],
    method: "blueNoise",
    cell: 1.3,
    gamma,
    knockout: true,
    blend: "multiply",
  });
  const ground = [
    Art(h, at(page.edge, page.footTop(dome), page.wide, dome), {
      ...dust(ink.primary, 1.1),
      source: { kind: "linear", angle: 270 },
      ...moon("up", 0.58, 0.05),
    }),
    Imprint(h, brand, put(SIDE, page.textTop(foot), INNER)),
  ];
  return {
    margins: [86, SIDE, page.footMargin(foot), SIDE],
    firstMargins: [hero, SIDE, page.footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Disc(h, page, [WIDE * 0.74, -40], 270, dust(ink.primary, 0.55)),
          Disc(h, page, [WIDE * 0.56, 92], 58, dust(ink.second, 0.62)),
          h.view.style({ ...put(SIDE, 196, INNER), gap: 12 }).children(
            Poster(h, [shown], INNER, 72, {
              family: "Plex Serif",
              fontWeight: 600,
              color: ink.night,
              letterSpacing: -1.6,
            }),
            Tagline(h, brand, { fontSize: 10.5 }),
          ),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          Disc(h, page, [WIDE - SIDE - 20, -12], 70, dust(ink.primary, 0.55)),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE, 41, INNER - 90), color: ink.night, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
