import { Ruler } from "../compose.js";
import { initials, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import { at, Bar, BLACK, EDGE, Foot, inks, INNER, Lines, Logo, Meta, Mosaic, PAGE, put, Running, SIDE, Tagline, Title, WHITE, WIDE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const command = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const size = 132;
  const slug = `${brand.name
    .toLocaleLowerCase("pt-BR")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "")}·`;
  const side = Lines(h, at(EDGE + 4, EDGE, 14, PAGE), Ruler({ length: PAGE, color: ink.primary, vertical: true }));
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [204, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          side,
          Mosaic(h, at(WIDE - SIDE - size, 40, size, size), {
            source: {
              kind: "text",
              text: initials(brand.name),
              family: "Geist",
              fontWeight: 700,
              align: "center",
            },
            marks: { kind: "sequence", text: slug, family: "Plex Mono", fontWeight: 500 },
            palette: [mixColor(BLACK, WHITE, 0.25)],
            size: 4.4,
            pitch: [2.64, 4.7],
            threshold: 0.5,
          }),
          Bar(h, { ...at(SIDE, 44, 26, 4), background: ink.second }),
          Title(h, brand, 34, INNER - size - 22, {
            ...put(SIDE, 64, INNER - size - 22),
            family: "Geist",
            fontWeight: 600,
            letterSpacing: -1,
          }),
          Tagline(h, brand, { ...put(SIDE, 116, INNER - size - 22), fontSize: 9.5 }),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({ ...at(SIDE, 140, 150, 30), justify: "center", align: "start" })
                .children(Logo(h, brand.logo, 150, 30)),
          Bar(h, { ...at(SIDE, 184, INNER, 0.6), background: "ink" }),
        ),
      ),
      h.background(
        h.layer(
          side,
          Bar(h, { ...at(SIDE, 44, 26, 4), background: ink.second }),
          Running(h, brand, { ...put(SIDE, 56, INNER), color: "ink" }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: "ink", height: 0.6 }),
    ],
  };
};
