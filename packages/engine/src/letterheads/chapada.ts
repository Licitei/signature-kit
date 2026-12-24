import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  BLACK,
  brief,
  Disc,
  Imprint,
  inks,
  INNER,
  moon,
  photoSource,
  Poster,
  Running,
  sheet,
  SIDE,
  Tagline,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, ArtZone, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

const TALL_ART = 278;
const DOME = 78;

export const chapadaZone = (_brand: Brand): ArtZone => ({ hero: TALL_ART + 126, foot: DOME + 60 });

export const chapada = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const page = sheet(artwork.inset);
  const sky = mixColor(ink.primary, BLACK, 0.34);
  const mid = mixColor(ink.primary, WHITE, 0.4);
  const tones = [sky, mid, WHITE];
  const cell = 1.3;
  const tall = TALL_ART;
  const dome = DOME;
  const { hero: firstTop, foot } = chapadaZone(brand);
  const shown = brief(brand);
  const box = at(page.edge, page.edge, page.wide, tall);
  const hang = moon("down", 0.6, 0.5);
  const hero =
    artwork.photo === undefined
      ? [
          h.dither.style(box).art({
            source: { kind: "linear", angle: 90 },
            palette: tones,
            cell,
            gamma: 1.25,
            knockout: true,
            ...hang,
          }),
          h.dither.style(box).art({
            source: { kind: "noise", seed: 23, scale: 340, octaves: 5, bands: 5 },
            palette: [sky, WHITE],
            cell,
            contrast: 1.4,
            brightness: 0.3,
            knockout: true,
            ...moon("down", 0.56, 0.25, 0.78),
          }),
          Disc(h, page, [WIDE * 0.74, 96], 46, {
            palette: [ink.second, WHITE],
            cell,
            gamma: 4,
            contrast: 2,
            knockout: true,
          }),
        ]
      : [
          h.dither.style(box).art({
            source: photoSource(artwork.photo),
            palette: tones,
            cell,
            knockout: true,
            ...hang,
          }),
          artwork.highlights === undefined
            ? undefined
            : h.dither.style(box).art({
                source: photoSource(artwork.highlights),
                palette: [ink.second, WHITE],
                cell,
                contrast: 0.6,
                knockout: true,
                ...hang,
              }),
        ];
  const ground = [
    h.dither.style(at(page.edge, page.footTop(dome), page.wide, dome)).art({
      source: { kind: "linear", angle: 270 },
      palette: tones,
      cell,
      gamma: 0.8,
      knockout: true,
      ...moon("up", 0.56, 0.3),
    }),
    Imprint(h, brand, at(SIDE, page.textTop(foot), INNER)),
  ];
  const top = tall + 4;
  return {
    margins: [86, SIDE, page.footMargin(foot), SIDE],
    firstMargins: [firstTop, SIDE, page.footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...hero,
          h.view
            .style({ ...at(SIDE, top, INNER), gap: 8 })
            .children(
              Poster(h, [shown], INNER, 72, { family: "Geist", color: sky, letterSpacing: -2.4 }),
              Tagline(h, brand, { fontSize: 10.5 }),
            ),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          h.shape.style({ ...at(SIDE, 42, 22, 3), background: ink.second }),
          Running(
            h,
            { ...brand, name: shown },
            { ...at(SIDE, 52, INNER), color: sky, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
