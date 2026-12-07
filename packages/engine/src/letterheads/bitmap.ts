import type { Brand } from "../letterheads.js";
import { Art, at, EDGE, Foot, FULL, inks, INNER, Logo, Meta, photoSource, put, Running, SIDE, Tagline, Title, WHITE, WIDE } from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const bitmap = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const picture = (height: number) =>
    Art(h, at(EDGE, EDGE, FULL, height), {
      source:
        artwork.photo === undefined
          ? { kind: "noise", seed: 14, scale: 230, octaves: 4 }
          : photoSource(artwork.photo),
      palette: [ink.primary, WHITE],
      method: "bayer4",
      cell: 1.5,
      contrast: artwork.photo === undefined ? 1.6 : 0.25,
    });
  const strip = 76;
  const tall = 168;
  return {
    margins: [86, SIDE, 34, SIDE],
    firstMargins: [tall + strip + EDGE + 62, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          picture(tall),
          h.view
            .style({
              ...at(EDGE, EDGE + tall, FULL, strip),
              background: ink.primary,
              justify: "center",
              padding: [0, SIDE - EDGE, 0, SIDE - EDGE],
            })
            .children(
              Title(h, brand, 50, INNER, {
                family: "Geist",
                letterSpacing: -1.6,
                lineHeight: 1,
                color: WHITE,
              }),
            ),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(WIDE - SIDE - 132, EDGE + 18, 132, 40),
                  background: WHITE,
                  padding: 6,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, 118, 28)),
          Tagline(h, brand, {
            ...put(SIDE, EDGE + tall + strip + 14, INNER),
            fontSize: 9.5,
            color: "ink",
          }),
        ),
      ),
      h.background(
        h.layer(
          picture(12),
          h.view
            .style({
              ...at(EDGE, EDGE + 12, FULL, 26),
              background: ink.primary,
              justify: "center",
              padding: [0, SIDE - EDGE, 0, SIDE - EDGE],
            })
            .children(Running(h, brand, { color: WHITE })),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: ink.primary, height: 1.4 }),
    ],
  };
};
