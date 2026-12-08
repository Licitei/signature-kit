import { CellGrid, fractalNoise } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Address,
  at,
  Bar,
  BLACK,
  brief,
  Caption,
  EDGE,
  Foot,
  FULL,
  halves,
  inks,
  INNER,
  Lines,
  MONO,
  Plate,
  put,
  SIDE,
  Tagline,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const figure = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const grey = mixColor(BLACK, WHITE, 0.82);
  const line = mixColor(BLACK, WHITE, 0.7);
  const seed = brand.name.length * 7 + (brand.name.codePointAt(0) ?? 0);
  const tone = (cell: number, columns: number) =>
    fractalNoise((cell % columns) * 0.83 + 0.37, Math.floor(cell / columns) * 0.83 + 0.61, seed, 2);
  const plate = (columns: number, rows: number, size: number, gap: number) =>
    CellGrid({
      columns,
      rows,
      size,
      gap,
      stroke: grey,
      width: 0.01,
      lit: Array.from({ length: columns * rows }, (_, cell) => ({
        cell,
        fill:
          tone(cell, columns) > 0.66
            ? ink.primary
            : tone(cell, columns) < 0.3
              ? ink.second
              : tone(cell, columns) > 0.6
                ? ink.soft
                : grey,
      })),
    });
  const words = brand.name.length <= 40 ? halves(brand.name) : halves(brief(brand.name));
  const columns = 30;
  const rows = 9;
  const step = 17;
  const size = 10;
  const top = 50 + words.length * 50 + 20;
  const frame = 54 + rows * step + 38;
  const inner = FULL - 24;
  const left = EDGE + 12 + (inner - (columns * step - (step - size))) / 2;
  const label = brief(brand.name).toLocaleLowerCase("pt-BR");
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [top + frame + 26, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...words.map((text, index) =>
            h.text
              .style({
                ...put(
                  SIDE,
                  44 + index * 50,
                  INNER - (brand.logo === undefined || index > 0 ? 0 : 150),
                ),
                family: "Geist",
                fontWeight: 500,
                fontSize: 50,
                letterSpacing: -1.8,
                lineHeight: 1,
                color: "ink",
                fitSingleLine: true,
                fitMinScale: 0.3,
              })
              .children(text),
          ),
          Plate(h, brand, WIDE - SIDE - 130, 46, 130, 40),
          Bar(h, {
            ...at(EDGE, top, FULL, frame),
            background: mixColor(BLACK, WHITE, 0.955),
            borderColor: line,
            borderWidth: 0.6,
          }),
          Caption(h, { ...put(EDGE, top + 8, FULL), textAlign: "center" }).children(
            `[ fig. 1 — ${label} ]`,
          ),
          Bar(h, {
            ...at(EDGE + 12, top + 24, inner, frame - 36),
            background: WHITE,
            borderColor: line,
            borderWidth: 0.6,
          }),
          Caption(h, put(left, top + 34, 300)).children(`[ fig. 1a · ${brand.cnpj ?? label} ]`),
          Caption(h, { ...put(WIDE - left - 200, top + 34, 200), textAlign: "right" }).children(
            `${rows} × ${columns} · folha `,
            h.pageNumber,
            "/",
            h.totalPages,
          ),
          Lines(
            h,
            at(left, top + 54, columns * step, rows * step),
            plate(columns, rows, size, step - size),
          ),
          Bar(h, {
            ...at(left, top + 54 + rows * step + 3, WIDE - left * 2, 0.5),
            background: line,
          }),
          h.row
            .style({
              ...put(left, top + 54 + rows * step + 12, WIDE - left * 2),
              gap: 14,
              align: "center",
            })
            .children(
              Bar(h, {
                width: 6,
                height: 6,
                background: ink.primary,
                shrink: 0,
                margin: [0, -8, 0, 0],
              }),
              Caption(h, { width: 150, shrink: 0 }).children(brand.contact?.site ?? label),
              brand.contact?.email === undefined
                ? undefined
                : Bar(h, {
                    width: 6,
                    height: 6,
                    background: ink.second,
                    shrink: 0,
                    margin: [0, -8, 0, 0],
                  }),
              brand.contact?.email === undefined
                ? undefined
                : Caption(h, { width: 180, shrink: 0 }).children(brand.contact.email),
              Caption(h, { basis: 1, grow: 1, textAlign: "right" }).children(
                brand.contact?.phone ?? "",
              ),
            ),
        ),
      ),
      h.background(
        h.layer(
          Lines(h, at(SIDE, 40, 200, 20), plate(16, 2, 6, 3.4)),
          Caption(h, { ...put(SIDE + 200, 45, INNER - 200), textAlign: "right" }).children(
            "[ fig. ",
            h.pageNumber,
            " — ",
            label,
            " ]",
          ),
          Bar(h, { ...at(SIDE, 66, INNER, 0.6), background: "ink" }),
        ),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 22, 0], gap: 2 })
        .children(Tagline(h, brand, { fontSize: 10.5, color: "ink" }), Address(h, brand, MONO)),
      Foot(h, brand, MONO, { background: "ink", height: 0.6 }),
    ],
  };
};
