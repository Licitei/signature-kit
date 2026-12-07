import type { View } from "@effect/ui";
import { RuleLine } from "../compose.js";
import type { Style } from "../compose.js";
import type { Brand } from "../letterheads.js";
import { BLACK, INNER, Legal, Lines, Logo, MetaCell, MetaValue, MONO, PageOf, SIDE, Tagline } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const datasheet = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const line = 0.5;
  const cell = (label: string, grow: number, value: View.Content<M> | undefined) =>
    MetaCell(h, label, value, { grow });
  const value = (text: string | undefined, style: Style = {}) => MetaValue(h, text, style);
  const dashes = RuleLine({ length: INNER, color: BLACK, style: "dashed" });
  const rule = Lines(h, { width: INNER, height: 1.2, margin: [12, 0, 0, 0] }, dashes);
  const { length } = brand.name;
  return {
    margins: [56, SIDE, 34, SIDE],
    firstMargins: [56, SIDE, 34, SIDE],
    bands: [
      h.firstHeader.style({ margin: [0, 0, 24, 0] }).children(
        h.row.style({ margin: [0, line, 0, 0] }).children(
          cell(
            "EMPRESA",
            4,
            h.text
              .style({
                ...MONO,
                fontWeight: 700,
                color: "ink",
                lineHeight: 1.12,
                ...(length <= 44
                  ? { fontSize: 22, fitSingleLine: true, fitMinScale: 0.4 }
                  : { fontSize: 11 }),
              })
              .children(brand.name),
          ),
          brand.logo === undefined
            ? undefined
            : cell("MARCA", 1.3, Logo(h, brand.logo, 96, 26)),
        ),
        h.row
          .style({ margin: [0, line, 0, 0] })
          .children(
            cell("CNPJ", 1.25, value(brand.cnpj)),
            cell("TELEFONE", 1, value(brand.contact?.phone)),
            cell("E-MAIL", 1.5, value(brand.contact?.email)),
            cell("SITE", 1.3, value(brand.contact?.site)),
          ),
        h.row
          .style({ margin: [0, line, 0, 0] })
          .children(
            cell("ENDEREÇO", 4, value(brand.address)),
            cell("FOLHA", 1, PageOf(h, { ...MONO, color: "ink", fontSize: 7.8 })),
          ),
        rule,
      ),
      h.header.style({ margin: [0, 0, 22, 0] }).children(
        h.row
          .style({ margin: [0, line, 0, 0] })
          .children(
            cell("EMPRESA", 4, value(brand.name, { fontWeight: 700 })),
            cell("FOLHA", 1, PageOf(h, { ...MONO, color: "ink", fontSize: 7.8 })),
          ),
      ),
      h.footer
        .style({ margin: [14, 0, 0, 0], ...MONO })
        .children(
          Lines(h, { width: INNER, height: 1.2, margin: [0, 0, 8, 0] }, dashes),
          Legal(h, brand, MONO),
          Tagline(h, brand, { ...MONO, fontSize: 7 }),
        ),
    ],
  };
};
