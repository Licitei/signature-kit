import { Misregister } from "../compose.js";
import type { Brand } from "../letterheads.js";
import { Art, at, Bar, EDGE, Foot, FULL, inks, INNER, Lines, Meta, photoSource, Plate, put, Running, SIDE, Tagline, Title, WHITE, WIDE } from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const riso = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const first = ink.primary;
  const second = ink.second;
  const tall = 196;
  const plates =
    artwork.photo === undefined
      ? [
          Art(h, at(WIDE - EDGE - 330, EDGE, 330, tall), {
            source: { kind: "radial", center: [0.7, 0.1], radius: 0.6 },
            palette: [second, WHITE],
            cell: 1.2,
            gamma: 3,
            knockout: true,
          }),
          Art(h, at(EDGE, EDGE + 44, FULL, tall - 44), {
            source: { kind: "linear", angle: 180 },
            palette: [first, WHITE],
            method: "halftoneDots",
            cell: 1.15,
            period: 6,
            angle: 24,
            gamma: 0.8,
            knockout: true,
            blend: "multiply",
          }),
        ]
      : [
          Art(h, at(EDGE, EDGE, FULL - 5, tall), {
            source: photoSource(artwork.photo),
            palette: [second, WHITE],
            method: "halftoneDots",
            cell: 1.15,
            period: 4.6,
            angle: 75,
            brightness: 0.12,
            knockout: true,
          }),
          Art(h, at(EDGE + 5, EDGE + 4, FULL - 5, tall), {
            source: photoSource(artwork.photo),
            palette: [first, WHITE],
            method: "halftoneDots",
            cell: 1.15,
            period: 4.6,
            angle: 15,
            contrast: 0.35,
            knockout: true,
            blend: "multiply",
          }),
        ];
  const loose = (x: number, y: number, color: string) =>
    Bar(h, { ...at(x, y, 5.7, 5.7), background: color });
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [352, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...plates,
          Lines(h, at(SIDE, 222, INNER + 2, 70), Misregister({ size: [INNER, 66], colors: [second, first] })),
          h.view
            .style({ ...at(SIDE, 222, INNER, 66), justify: "center", padding: [0, 16, 0, 16] })
            .children(
              Title(h, brand, 40, INNER - 32, {
                family: "Geist",
                letterSpacing: -1.1,
                color: WHITE,
              }),
            ),
          loose(WIDE - SIDE - 5.7, 296, second),
          loose(WIDE - SIDE - 11.4, 301.7, first),
          loose(WIDE - SIDE - 22.8, 296, first),
          loose(SIDE - 11.4, 222, second),
          loose(SIDE - 17.1, 233.4, first),
          Tagline(h, brand, { ...put(SIDE, 302, INNER - 190), fontSize: 9.5, color: "ink" }),
          Plate(h, brand, WIDE - SIDE - 170, 300, 130, 30),
        ),
      ),
      h.background(
        h.layer(
          Lines(h, at(SIDE, 34, 222, 26), Misregister({ size: [220, 22], colors: [second, first], offset: [1.4, 1.4] })),
          Running(h, brand, {
            ...put(SIDE + 8, 41, 204),
            color: WHITE,
            fitSingleLine: true,
            fitMinScale: 0.4,
          }),
          loose(SIDE + 228, 34, second),
          loose(SIDE + 233.7, 39.7, first),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: first, height: 1 }),
    ],
  };
};
