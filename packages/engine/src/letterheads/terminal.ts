import type { View } from "@effect/ui";
import { RuleLine } from "../compose.js";
import { contrastRatio } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  BLACK,
  brief,
  ContactLines,
  EDGE,
  Footer,
  FULL,
  halves,
  inks,
  INNER,
  Lines,
  MONO,
  Mosaic,
  put,
  SIDE,
  upper,
  WHITE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const terminal = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const words = halves(upper(brief(brand.name)));
  const wide = INNER - 10;
  const size = Math.min(104, (wide - 32) / (0.6 * Math.max(...words.map((text) => text.length))));
  const tall = Math.round(34 + words.length * size + 26);
  const top = 74;
  const onSecond = contrastRatio(ink.second, BLACK) >= 4.5 ? BLACK : WHITE;
  const dashes = (width: number) =>
    RuleLine({ length: width, color: BLACK, style: "dashed", pitch: 6 });
  const strip = (height: number, ...children: ReadonlyArray<View.Content<M>>) =>
    h.view
      .style({
        ...at(EDGE, EDGE, FULL, height),
        background: ink.second,
        justify: "center",
        padding: [0, SIDE - EDGE, 0, SIDE - EDGE],
      })
      .children(...children);
  const field = (label: string, value: View.Content<M> | undefined) =>
    value === undefined
      ? undefined
      : h.row
          .style({ gap: 8, align: "baseline" })
          .children(
            h.text
              .style({ ...MONO, fontSize: 8, color: "muted", width: 62, shrink: 0 })
              .children(label),
            h.text
              .style({ ...MONO, fontSize: 8, color: "muted", shrink: 0, width: 30 })
              .children("····"),
            h.view.style({ basis: 1, grow: 1 }).children(value),
          );
  const plain = (text: string | undefined) =>
    text === undefined
      ? undefined
      : h.text.style({ ...MONO, fontSize: 8.6, color: "ink", fontWeight: 700 }).children(text);
  const linked = ContactLines(h, brand, {
    ...MONO,
    fontSize: 8.6,
    color: ink.primary,
    textDecoration: "underline",
  });
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [top + tall + 30, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          strip(
            22,
            h.text
              .style({
                ...MONO,
                fontSize: 7.6,
                fontWeight: 700,
                color: onSecond,
                fitSingleLine: true,
                fitMinScale: 0.5,
              })
              .children(brand.tagline ?? brand.name),
          ),
          h.text
            .style({ ...put(SIDE, 52, INNER), ...MONO, fontSize: 8, color: "muted" })
            .children("$ empresa --identificar"),
          Mosaic(h, at(SIDE + 10.2, top + 11, wide, tall), {
            source: { kind: "linear" },
            marks: { kind: "characters", ramp: "░", family: "Plex Mono" },
            palette: [BLACK],
            size: 9,
            pitch: [5.4, 9],
            contrast: -1,
          }),
          h.view
            .style({
              ...at(SIDE, top, wide, tall),
              background: WHITE,
              borderColor: BLACK,
              borderWidth: 1.2,
              padding: [12, 16, 0, 16],
            })
            .children(
              h.row.style({ justify: "space-between" }).children(
                h.text
                  .style({
                    ...MONO,
                    fontSize: 7,
                    fontWeight: 700,
                    letterSpacing: 1.2,
                    color: "ink",
                    basis: 1,
                    grow: 1,
                  })
                  .children("┌─ EMPRESA"),
                h.text
                  .style({ ...MONO, fontSize: 7, fontWeight: 700, color: "ink" })
                  .children("[ folha ", h.pageNumber, "/", h.totalPages, " ]"),
              ),
              ...words.map((text) =>
                h.text
                  .style({
                    ...MONO,
                    fontSize: size,
                    fontWeight: 700,
                    lineHeight: 1,
                    letterSpacing: -2,
                    color: "ink",
                    fitSingleLine: true,
                    fitMinScale: 0.2,
                    width: wide - 32,
                  })
                  .children(text),
              ),
              h.text
                .style({
                  ...MONO,
                  fontSize: 9,
                  fontWeight: 700,
                  color: "ink",
                  margin: [8, 0, 0, 0],
                  fitSingleLine: true,
                  fitMinScale: 0.4,
                  width: wide - 32,
                })
                .children(`└─ ${brand.name}`),
            ),
        ),
      ),
      h.background(
        h.layer(
          strip(6),
          h.text
            .style({ ...put(SIDE, 44, INNER), ...MONO, fontSize: 8, color: "ink", fontWeight: 700 })
            .children("$ ", upper(brief(brand.name)), " --folha ", h.pageNumber, "/", h.totalPages),
          Lines(h, at(SIDE, 62, INNER, 2), dashes(INNER)),
        ),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 22, 0], gap: 2.5 })
        .children(
          field("cnpj", plain(brand.cnpj)),
          field("endereço", plain(brand.address)),
          ...linked.map((link, index) => field(`contato ${index + 1}`, link)),
          Lines(h, { width: INNER, height: 2, margin: [10, 0, 0, 0] }, dashes(INNER)),
        ),
      h.footer
        .style({ margin: [14, 0, 0, 0], ...MONO })
        .children(
          Lines(h, { width: INNER, height: 2, margin: [0, 0, 8, 0] }, dashes(INNER)),
          Footer(h, brand),
        ),
    ],
  };
};
