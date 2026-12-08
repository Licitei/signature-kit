import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  Bar,
  EDGE,
  Foot,
  FULL,
  halves,
  headline,
  inks,
  INNER,
  LegalName,
  Logo,
  Meta,
  photoSource,
  Poster,
  put,
  Running,
  SIDE,
  Tagline,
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
  const picture = (height: number) =>
    Art(h, at(left, EDGE, wide, height), {
      source:
        artwork.photo === undefined
          ? { kind: "noise", seed: 14, scale: 260, octaves: 5 }
          : photoSource(artwork.photo),
      palette: [ink.primary, WHITE],
      method: "bayer4",
      cell,
      contrast: artwork.photo === undefined ? 1.8 : 0.35,
      brightness: artwork.photo === undefined ? -0.06 : 0.1,
      gamma: artwork.photo === undefined ? 1 : 0.8,
    });
  const veil = (y: number, height: number) =>
    Art(h, at(left, y, wide, height), {
      source: { kind: "linear", angle: 270 },
      palette: [ink.primary, WHITE],
      method: "bayer4",
      cell,
      contrast: 1,
      knockout: true,
    });
  const tall = 236;
  const slab = 372;
  const pad = 22;
  const shown = headline(brand.name);
  return {
    margins: [92, SIDE, 34, SIDE],
    firstMargins: [slab + EDGE + (shown === brand.name ? 54 : 78), SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Bar(h, { ...at(left, EDGE + tall - 1, wide, slab - tall + 1), background: ink.primary }),
          picture(tall),
          veil(EDGE + tall - 140, 140),
          Poster(
            h,
            halves(upper(shown)),
            FULL - pad * 2,
            80,
            { family: "Geist", color: WHITE, letterSpacing: -2.2, lineHeight: 0.9 },
            {
              ...at(EDGE + pad, EDGE + tall - 20, FULL - pad * 2, slab - tall + 6),
              justify: "end",
            },
          ),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(EDGE + pad, EDGE + pad, 132, 40),
                  background: WHITE,
                  padding: 6,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, 118, 28)),
          h.view
            .style({ ...put(SIDE, EDGE + slab + 12, INNER), gap: 2 })
            .children(
              LegalName(h, brand, shown, { fontWeight: 600 }),
              Tagline(h, brand, { fontSize: 9.5, color: "ink" }),
            ),
        ),
      ),
      h.background(
        h.layer(
          picture(20),
          h.view
            .style({
              ...at(left, EDGE + 20, wide, 28),
              background: ink.primary,
              justify: "center",
              padding: [0, pad, 0, pad],
            })
            .children(
              Running(
                h,
                { ...brand, name: shown },
                { color: WHITE, fontWeight: 700, fontSize: 9, letterSpacing: 0.6 },
              ),
            ),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: ink.primary, height: 1.4 }),
    ],
  };
};
