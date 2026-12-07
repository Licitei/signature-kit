import { CellGrid } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import { Address, at, Bar, BLACK, brief, Caption, Cnpj, ContactLines, flat, Foot, inks, INNER, Lines, Logo, MONO, put, SIDE, Tagline, Title, WHITE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const figure = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const plate = (size: number, gap: number, rows: number, lit: readonly [number, number]) =>
    CellGrid({
      columns: 12,
      rows,
      size,
      gap,
      stroke: mixColor(BLACK, WHITE, 0.62),
      lit: [
        { cell: lit[0], fill: ink.primary },
        { cell: lit[1], fill: ink.second },
      ],
    });
  const size = 20;
  const gap = 3.4;
  const wide = 12 * (size + gap) - gap + 0.5;
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [262, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Lines(h, at(SIDE, 44, wide, 4 * (size + gap)), plate(size, gap, 4, [14, 31])),
          flat(h, at(SIDE + 0.25 + 9 * (size + gap), 44.25, size, size), ink.primary, size / 8),
          Caption(h, put(SIDE, 144, wide)).children(`[ fig. 1 — ${brief(brand.name).toLocaleLowerCase("pt-BR")} ]`),
          h.view
            .style({ ...put(SIDE + wide + 16, 44, INNER - wide - 16), gap: 2 })
            .children(
              brand.logo === undefined
                ? undefined
                : Logo(h, brand.logo, INNER - wide - 16, 34, { margin: [0, 0, 8, 0] }),
              Cnpj(h, brand, { ...MONO, color: "ink", fontWeight: 700 }),
              ...ContactLines(h, brand, MONO),
            ),
          Title(h, brand, 44, INNER, {
            ...put(SIDE, 172, INNER),
            family: "Geist",
            fontWeight: 500,
            letterSpacing: -1.5,
            lineHeight: 1.02,
          }),
          Tagline(h, brand, { ...put(SIDE, 226, INNER), fontSize: 9.5 }),
          Bar(h, { ...at(SIDE, 246, INNER, 0.6), background: "ink" }),
        ),
      ),
      h.background(
        h.layer(
          Lines(h, at(SIDE, 40, 140, 10), plate(8, 2.4, 1, [3, 8])),
          Caption(h, { ...put(SIDE + 136, 40.5, INNER - 136), textAlign: "right" }).children("[ fig. ", h.pageNumber, " — ", brief(brand.name).toLocaleLowerCase("pt-BR"), " ]"),
          Bar(h, { ...at(SIDE, 60, INNER, 0.6), background: "ink" }),
        ),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 22, 0] })
        .children(Address(h, brand, MONO)),
      Foot(h, brand, MONO, { background: "ink", height: 0.6 }),
    ],
  };
};
