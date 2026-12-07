import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import { Art, at, Bar, BLACK, EDGE, Foot, FULL, inks, INNER, Meta, photoSource, Plate, put, Running, SIDE, Tagline, Title, WHITE, WIDE } from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const chapada = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const sky = mixColor(ink.primary, BLACK, 0.3);
  const scene = (height: number, fade: boolean) => {
    const dissolve = fade ? { fade: { from: 0.72, to: 0.99 } } : {};
    const box = at(EDGE, EDGE, FULL, height);
    return artwork.photo === undefined
      ? [
          Art(h, box, {
            source: { kind: "linear", angle: 90 },
            palette: [sky, ink.primary, WHITE],
            cell: 1.2,
            gamma: 1.5,
            ...dissolve,
          }),
          Art(h, box, {
            source: { kind: "radial", center: [0.74, 0.62], radius: 0.16 },
            palette: [ink.second, WHITE],
            cell: 1.2,
            gamma: 3,
            knockout: true,
          }),
        ]
      : [
          Art(h, box, {
            source: photoSource(artwork.photo),
            palette: [sky, ink.primary, WHITE],
            cell: 1.2,
            ...dissolve,
          }),
          artwork.highlights === undefined
            ? undefined
            : Art(h, box, {
                source: photoSource(artwork.highlights),
                palette: [ink.second, WHITE],
                cell: 1.2,
                contrast: 0.6,
                knockout: true,
                ...dissolve,
              }),
        ];
  };
  return {
    margins: [80, SIDE, 34, SIDE],
    firstMargins: [372, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...scene(290, true),
          Title(h, brand, 44, INNER, {
            ...put(SIDE, 262, INNER),
            family: "Geist",
            color: sky,
            letterSpacing: -1.1,
          }),
          Tagline(h, brand, { ...put(SIDE, 314, INNER - 150), fontSize: 9.5, color: "ink" }),
          Plate(h, brand, WIDE - SIDE - 130, 306, 130, 30),
          Bar(h, { ...at(SIDE, 344, INNER, 1.2), background: sky }),
        ),
      ),
      h.background(
        h.layer(...scene(26, false), Running(h, brand, { ...put(SIDE, 52, INNER), color: sky })),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: sky, height: 0.8 }),
    ],
  };
};
