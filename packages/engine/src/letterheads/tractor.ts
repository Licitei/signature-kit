import { FeedHoles, RuleLine } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import { at, BLACK, brief, EDGE, Footer, FULL, inks, INNER, Lines, Meta, MONO, Mosaic, PAGE, Plate, put, Running, SIDE, upper, WHITE, WIDE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const tractor = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const strip = 23;
  const grey = mixColor(BLACK, WHITE, 0.55);
  const sides = Lines(h, at(EDGE, EDGE, FULL, PAGE), FeedHoles({ size: [FULL, PAGE], strip, color: grey }));
  const pitch = 2.5;
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [176, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          sides,
          Mosaic(h, at(SIDE, 42, INNER - (brand.logo === undefined ? 0 : 150), 70), {
            source: {
              kind: "text",
              text: upper(brief(brand.name)),
              family: "Geist",
              fontWeight: 700,
            },
            marks: { kind: "dots" },
            palette: [ink.deep],
            size: pitch * 0.92,
            pitch: [pitch, pitch],
            contrast: 1.2,
          }),
          Plate(h, brand, WIDE - SIDE - 130, 54, 130, 44),
          h.text
            .style({
              ...put(SIDE, 126, INNER),
              ...MONO,
              fontSize: 9,
              fontWeight: 700,
              letterSpacing: 0.6,
              color: "ink",
              fitSingleLine: true,
              fitMinScale: 0.5,
            })
            .children(upper(brand.name)),
          Lines(h, at(SIDE, 148, INNER, 4), RuleLine({ length: INNER, color: ink.deep, weight: 1.7, style: "dotted", pitch })),
          Lines(h, at(SIDE, 153, INNER, 4), RuleLine({ length: INNER, color: ink.deep, weight: 1.7, style: "dotted", pitch })),
        ),
      ),
      h.background(
        h.layer(
          sides,
          Running(h, brand, { ...put(SIDE, 46, INNER), ...MONO, color: "ink" }),
          Lines(h, at(SIDE, 60, INNER, 4), RuleLine({ length: INNER, color: ink.deep, weight: 1.7, style: "dotted", pitch })),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      h.footer
        .style({ margin: [14, 0, 0, 0], ...MONO })
        .children(
          Lines(h, { width: INNER, height: 4, margin: [0, 0, 7, 0] }, RuleLine({ length: INNER, color: ink.deep, weight: 1.7, style: "dotted", pitch })),
          Footer(h, brand),
        ),
    ],
  };
};
