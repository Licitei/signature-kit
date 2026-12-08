import type { View } from "@effect/ui";
import { RuleLine } from "../compose.js";
import type { Style } from "../compose.js";
import { initials } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  BLACK,
  brief,
  Contacts,
  halves,
  INNER,
  Legal,
  Lines,
  Logo,
  MetaCell,
  MetaValue,
  MONO,
  PageOf,
  SIDE,
  upper,
  WHITE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const datasheet = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const words = halves(upper(brief(brand.name)));
  const side = 132;
  const size = Math.min(
    84,
    (INNER - side - 24) / (0.57 * Math.max(...words.map((text) => text.length))),
  );
  const cell = (
    label: string,
    grow: number,
    value: View.Content<M> | undefined,
    edge: Style = { borderLeftWidth: 1, height: 36 },
  ) =>
    MetaCell(h, label, value, {
      grow,
      borderWidth: 0,
      borderColor: BLACK,
      margin: 0,
      padding: [6, 8, 7, 8],
      gap: 3,
      ...edge,
    });
  const lined = { align: "stretch", borderColor: BLACK, borderTopWidth: 1 } satisfies Style;
  const open = { height: 36 } satisfies Style;
  const value = (text: string | undefined, style: Style = {}) =>
    MetaValue(h, text, { fontSize: 9.4, fontWeight: 700, ...style });
  const dashes = RuleLine({ length: INNER, color: BLACK, style: "dashed" });
  const sheet = (size: number) =>
    h.view
      .style({
        background: BLACK,
        padding: [6, 8, 6, 8],
        width: side,
        shrink: 0,
        justify: "space-between",
      })
      .children(
        h.text
          .style({ ...MONO, fontSize: 5.6, fontWeight: 700, letterSpacing: 1.1, color: WHITE })
          .children("FOLHA"),
        h.text
          .style({
            ...MONO,
            fontSize: size,
            fontWeight: 700,
            lineHeight: 1,
            letterSpacing: -1,
            color: WHITE,
            textAlign: "right",
            fitSingleLine: true,
            fitMinScale: 0.3,
          })
          .children(h.pageNumber, "/", h.totalPages),
      );
  return {
    margins: [40, SIDE, 34, SIDE],
    firstMargins: [40, SIDE, 34, SIDE],
    bands: [
      h.firstHeader.style({ margin: [0, 0, 24, 0] }).children(
        h.view.style({ borderColor: BLACK, borderWidth: 1.5 }).children(
          h.row.style({ align: "stretch" }).children(
            h.view
              .style({
                basis: 1,
                grow: 1,
                borderColor: BLACK,
                borderRightWidth: 1,
                padding: [8, 10, 10, 10],
              })
              .children(
                h.text
                  .style({
                    ...MONO,
                    fontSize: 5.6,
                    fontWeight: 700,
                    letterSpacing: 1.1,
                    color: "muted",
                    margin: [0, 0, 4, 0],
                  })
                  .children("EMPRESA"),
                ...words.map((text) =>
                  h.text
                    .style({
                      ...MONO,
                      fontSize: size,
                      fontWeight: 700,
                      lineHeight: 0.98,
                      letterSpacing: -2,
                      color: BLACK,
                      fitSingleLine: true,
                      fitMinScale: 0.2,
                    })
                    .children(text),
                ),
                h.text
                  .style({
                    ...MONO,
                    fontSize: 8.6,
                    fontWeight: 700,
                    color: BLACK,
                    margin: [8, 0, 0, 0],
                    lineHeight: 1.35,
                  })
                  .children(brand.name),
              ),
            h.view.style({ width: side, shrink: 0 }).children(
              sheet(40),
              brand.logo === undefined
                ? cell(
                    "SIGLA",
                    1,
                    h.text
                      .style({
                        ...MONO,
                        fontSize: 30,
                        fontWeight: 700,
                        color: BLACK,
                        lineHeight: 1,
                      })
                      .children(initials(brand.name)),
                    {},
                  )
                : cell("MARCA", 1, Logo(h, brand.logo, side - 18, 40), {}),
            ),
          ),
          brand.cnpj === undefined && brand.contact === undefined
            ? undefined
            : h.row
                .style(lined)
                .children(
                  cell("CNPJ", 1.25, value(brand.cnpj), open),
                  cell("TELEFONE", 1, value(brand.contact?.phone)),
                  cell("E-MAIL", 1.5, value(brand.contact?.email)),
                  cell("SITE", 1.2, value(brand.contact?.site)),
                ),
          brand.address === undefined && brand.tagline === undefined
            ? undefined
            : h.row
                .style(lined)
                .children(
                  cell("ENDEREÇO", 1.6, value(brand.address, { fontWeight: 400 }), open),
                  cell("ATIVIDADE", 1, value(brand.tagline, { fontWeight: 400 })),
                ),
        ),
        Lines(h, { width: INNER, height: 1.2, margin: [14, 0, 0, 0] }, dashes),
      ),
      h.header
        .style({ margin: [0, 0, 22, 0] })
        .children(
          h.view
            .style({ borderColor: BLACK, borderWidth: 1.5 })
            .children(
              h.row
                .style({ align: "stretch" })
                .children(
                  cell("EMPRESA", 1, value(upper(brand.name), { fontSize: 12 }), open),
                  sheet(20),
                ),
            ),
        ),
      h.footer
        .style({ margin: [14, 0, 0, 0], ...MONO })
        .children(
          Lines(h, { width: INNER, height: 1.2, margin: [0, 0, 8, 0] }, dashes),
          Legal(h, brand, MONO),
          Contacts(h, brand, MONO),
          PageOf(h, MONO),
        ),
    ],
  };
};
