import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  Bar,
  BLACK,
  EDGE,
  Foot,
  FULL,
  halves,
  headline,
  inks,
  INNER,
  LegalName,
  Meta,
  photoSource,
  Plate,
  Poster,
  put,
  Running,
  SIDE,
  Tagline,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const chapada = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const sky = mixColor(ink.primary, BLACK, 0.34);
  const mid = mixColor(ink.primary, WHITE, 0.4);
  const tones = [sky, mid, WHITE];
  const cell = 1.3;
  const scene = (height: number, fade: boolean) => {
    const dissolve = fade ? { fade: { angle: 90, from: 0.6, to: 0.93 } } : {};
    const box = at(EDGE, EDGE, FULL, height);
    return artwork.photo === undefined
      ? [
          Art(h, box, {
            source: { kind: "linear", angle: 90 },
            palette: tones,
            cell,
            gamma: 1.25,
            ...dissolve,
          }),
          Art(h, at(EDGE, EDGE + height * 0.46, FULL, height * 0.54), {
            source: { kind: "noise", seed: 23, scale: 340, octaves: 5, bands: 5 },
            palette: [sky, WHITE],
            cell,
            contrast: 1.4,
            brightness: 0.2,
            knockout: true,
            fade: { angle: 90, from: fade ? 0.2 : 0.9, to: fade ? 0.78 : 1 },
          }),
          Art(h, box, {
            source: { kind: "radial", center: [0.72, 0.5], radius: (0.2 * height) / 300 + 0.04 },
            palette: [ink.second, WHITE],
            cell,
            gamma: 4,
            contrast: 2,
            knockout: true,
          }),
        ]
      : [
          Art(h, box, { source: photoSource(artwork.photo), palette: tones, cell, ...dissolve }),
          artwork.highlights === undefined
            ? undefined
            : Art(h, box, {
                source: photoSource(artwork.highlights),
                palette: [ink.second, WHITE],
                cell,
                contrast: 0.6,
                knockout: true,
                ...dissolve,
              }),
        ];
  };
  const shown = headline(brand.name);
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [shown === brand.name ? 446 : 462, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...scene(312, true),
          Poster(
            h,
            halves(shown),
            INNER,
            62,
            { family: "Geist", color: sky, letterSpacing: -1.6 },
            { ...at(SIDE, 264, INNER, 124), justify: "end" },
          ),
          h.view
            .style({ ...put(SIDE, 398, INNER - 150), gap: 2 })
            .children(
              LegalName(h, brand, shown, { fontWeight: 600 }),
              Tagline(h, brand, { fontSize: 9.5, color: "ink" }),
            ),
          Plate(h, brand, WIDE - SIDE - 130, 392, 130, 30),
          Bar(h, { ...at(SIDE, shown === brand.name ? 428 : 446, INNER, 1.4), background: sky }),
          Bar(h, { ...at(SIDE, shown === brand.name ? 428 : 446, 56, 4), background: ink.second }),
        ),
      ),
      h.background(
        h.layer(
          ...scene(30, false),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE, 56, INNER), color: sky, fontWeight: 700 },
          ),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: sky, height: 0.8 }),
    ],
  };
};
