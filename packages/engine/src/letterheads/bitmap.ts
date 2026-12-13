import type { DitherArt, Style } from "../compose.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  brief,
  Imprint,
  inks,
  INNER,
  moon,
  photoSource,
  Poster,
  put,
  Running,
  sheet,
  SIDE,
  Tagline,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, ArtZone, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

const TALL_ART = 246;
const DOME = 74;

export const bitmapZone = (_brand: Brand): ArtZone => ({ hero: TALL_ART + 150, foot: DOME + 60 });

export const bitmap = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const page = sheet(artwork.inset);
  const shown = brief(brand);
  const tall = TALL_ART;
  const dome = DOME;
  const { hero, foot } = bitmapZone(brand);
  const crisp = (rise: "up" | "down") => moon(rise, 0.5, 0.985);
  const bits = (box: Style, art: Partial<DitherArt> & Pick<DitherArt, "source">) =>
    Art(h, box, {
      palette: [ink.primary, WHITE],
      method: "bayer4",
      cell: 2,
      knockout: true,
      ...art,
    });
  const ground = [
    bits(at(page.edge, page.footTop(dome), page.wide * 0.56, dome), {
      source: { kind: "linear", angle: 270 },
      gamma: 0.7,
      ...crisp("up"),
    }),
    Imprint(h, brand, put(SIDE, page.textTop(foot), INNER)),
  ];
  return {
    margins: [86, SIDE, page.footMargin(foot), SIDE],
    firstMargins: [hero, SIDE, page.footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          bits(
            at(page.edge, page.edge, page.wide, tall),
            artwork.photo === undefined
              ? {
                  source: { kind: "noise", seed: 14, scale: 420, octaves: 5 },
                  contrast: 0.5,
                  brightness: -0.22,
                  ...crisp("down"),
                }
              : {
                  source: photoSource(artwork.photo),
                  contrast: 0.35,
                  brightness: 0.1,
                  gamma: 0.8,
                  ...crisp("down"),
                },
          ),
          h.view.style({ ...put(SIDE, tall + 22, INNER), gap: 8 }).children(
            Poster(h, [upper(shown)], INNER, 76, {
              family: "Geist",
              color: ink.primary,
              letterSpacing: -2.4,
            }),
            Tagline(h, brand, { fontSize: 10.5 }),
          ),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          bits(at(WIDE - SIDE - 84, page.edge, 84, 30), {
            source: { kind: "linear", angle: 90 },
            gamma: 0.7,
            ...crisp("down"),
          }),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE, 41, INNER - 110), color: ink.primary, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
