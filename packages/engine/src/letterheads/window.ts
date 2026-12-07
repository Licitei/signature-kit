import { WindowFrame } from "../compose.js";
import type { Brand } from "../letterheads.js";
import { at, Bar, BLACK, brief, EDGE, flat, Footer, FULL, Lines, Meta, MONO, PAGE, Plate, put, SIDE, Tagline, Title, WHITE, WIDE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const window = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const bar = 26;
  const status = 46;
  const scroll = 13;
  const chrome = WindowFrame({ size: [FULL, PAGE], bar, status, scroll, color: BLACK });
  const frame = [
    flat(h, at(WIDE - EDGE - scroll, EDGE + bar, scroll - 0.5, PAGE - bar - status), BLACK, 1.5),
    Lines(h, at(EDGE, EDGE, FULL, PAGE), chrome),
    h.view
      .style({ ...at(EDGE + 40, EDGE + 3, FULL - 80, bar - 6), justify: "center", align: "center" })
      .children(
        h.view
          .style({ background: WHITE, padding: [3, 10, 3, 10] })
          .children(
            h.text
              .style({ family: "Geist", fontSize: 9.5, fontWeight: 700, color: "ink", lineHeight: 1 })
              .children(brief(brand.name)),
          ),
      ),
  ];
  const right = SIDE + scroll;
  const width = WIDE - SIDE - right;
  return {
    margins: [EDGE + bar + 24, right, EDGE + 8, SIDE],
    firstMargins: [EDGE + bar + 138, right, EDGE + 8, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...frame,
          Title(h, brand, 38, width - (brand.logo === undefined ? 0 : 140), {
            ...put(SIDE, EDGE + bar + 24, width - (brand.logo === undefined ? 0 : 140)),
            family: "Geist",
            letterSpacing: -1.2,
          }),
          Tagline(h, brand, { ...put(SIDE, EDGE + bar + 74, width - 140), ...MONO, fontSize: 8 }),
          Plate(h, brand, WIDE - right - 124, EDGE + bar + 26, 124, 40),
          Bar(h, { ...at(EDGE, EDGE + bar + 100, FULL - scroll, 1), background: BLACK }),
          flat(h, at(EDGE + 1, EDGE + bar + 101, FULL - scroll - 1, 4.5), BLACK, 1.5),
          Bar(h, { ...at(EDGE, EDGE + bar + 105.5, FULL - scroll, 1), background: BLACK }),
        ),
      ),
      h.background(h.layer(...frame)),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      h.footer
        .style({ margin: [16, right - SIDE - scroll, 0, 0], height: status - 12, ...MONO })
        .children(Footer(h, brand)),
    ],
  };
};
