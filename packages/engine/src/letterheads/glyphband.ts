import type { Style } from "../compose.js";
import type { Brand } from "../letterheads.js";
import { at, Bar, EDGE, Foot, inks, INNER, Meta, Mosaic, Plate, put, Running, SIDE, Tagline, Title, WIDE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const glyphband = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const serif = { family: "Plex Serif" } satisfies Style;
  const band = (x: number, rows: number) =>
    Mosaic(h, at(x, EDGE, WIDE - EDGE - x, rows * 7.75), {
      source: { kind: "linear", angle: 180 },
      marks: { kind: "characters", ramp: "§¶§¶////// ", family: "Plex Mono", fontWeight: 500 },
      palette: [ink.deep, ink.primary, ink.soft],
      size: 7.2,
      pitch: [7.1, 7.75],
      gamma: 0.8,
      dither: true,
    });
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [196, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          band(SIDE + INNER * 0.3, 8),
          Title(h, brand, 34, INNER, {
            ...put(SIDE, 92, INNER),
            ...serif,
            fontWeight: 600,
            letterSpacing: -0.5,
            color: "ink",
          }),
          Tagline(h, brand, {
            ...put(SIDE, 140, INNER - 150),
            ...serif,
            fontSize: 9.5,
          }),
          Plate(h, brand, WIDE - SIDE - 130, 132, 130, 28),
          Bar(h, { ...at(SIDE, 168, INNER, 1.6), background: ink.deep }),
          Bar(h, { ...at(SIDE, 171.4, INNER, 0.4), background: ink.deep }),
        ),
      ),
      h.background(
        h.layer(
          band(SIDE + INNER * 0.45, 3),
          Running(h, brand, { ...put(SIDE, 50, INNER), ...serif, color: ink.deep }),
          Bar(h, { ...at(SIDE, 64, INNER, 0.8), background: ink.deep }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, serif)),
      Foot(h, brand, serif, { background: ink.deep, height: 0.8 }),
    ],
  };
};
