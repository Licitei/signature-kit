import { LineField } from "../compose.js";
import type { Style } from "../compose.js";
import { brandPrimary, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  Bar,
  brief,
  EDGE,
  Foot,
  FULL,
  inks,
  INNER,
  Lines,
  Logo,
  MONO,
  put,
  Running,
  SIDE,
  Tagline,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const scanline = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const glow = mixColor(brandPrimary(brand), WHITE, 0.7);
  const spark = brand.colors?.secondary ?? WHITE;
  const panel = (height: number) => [
    Bar(h, { ...at(EDGE, EDGE, FULL, height), background: ink.night }),
    Art(h, at(EDGE, EDGE, FULL, 12.78), {
      source: { kind: "linear", angle: 0 },
      palette: [spark, glow, ink.night],
      method: "bayer4",
      cell: 1.42,
      knockout: true,
    }),
  ];
  const beam = (box: Style, seed: number, color: string, period: number, brightness: number) =>
    Art(h, box, {
      source: { kind: "noise", seed, scale: 64, octaves: 2 },
      palette: [color, ink.night],
      method: "halftoneLines",
      cell: 1.3,
      period,
      angle: 0,
      contrast: 1.1,
      brightness,
      fade: { angle: 90, from: 0.25, to: 1 },
      knockout: true,
    });
  const bars = (x: number, y: number, width: number, height: number) => [
    beam(at(x, y, width, height), 4, glow, 8, 0.2),
    beam(at(x, y, width, height), 11, spark, 16, 0.3),
    Lines(
      h,
      at(x, y, width, height),
      LineField({ size: [width, height], spacing: 2.6, color: ink.night, width: 1 }),
    ),
  ];
  const tag = (label: string, value: string | undefined) =>
    value === undefined
      ? undefined
      : h.row.style({ gap: 7, align: "start" }).children(
          h.view
            .style({ background: ink.primary, width: 34, padding: [2, 0, 2, 0], shrink: 0 })
            .children(
              h.text
                .style({
                  ...MONO,
                  fontSize: 5.8,
                  fontWeight: 700,
                  letterSpacing: 1,
                  color: WHITE,
                  textAlign: "center",
                })
                .children(label),
            ),
          h.text.style({ ...MONO, fontSize: 7.4, color: "ink", basis: 1, grow: 1 }).children(value),
        );
  const shown = upper(brief(brand.name));
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [318, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...panel(260),
          ...bars(EDGE, EDGE + 13, FULL, 118),
          Bar(h, { ...at(WIDE - EDGE - 40, EDGE + 13, 5.2, 118), background: WHITE }),
          Bar(h, { ...at(WIDE - EDGE - 30, EDGE + 13, 2.6, 118), background: spark }),
          Lines(
            h,
            at(WIDE - EDGE - 44, EDGE + 13, 22, 118),
            LineField({ size: [22, 118], spacing: 2.6, color: ink.night, width: 0.8 }),
          ),
          Art(h, at(SIDE - 16, 158, INNER + 32, 82), {
            source: { kind: "text", text: shown, family: "Geist", fontWeight: 700 },
            palette: [WHITE, ink.night],
            method: "halftoneLines",
            cell: 1.3,
            period: 2,
            angle: 90,
            brightness: 0.5,
            knockout: true,
          }),
          h.text
            .style({
              ...put(SIDE - 16, 250, INNER + 32 - (brand.logo === undefined ? 0 : 124)),
              ...MONO,
              fontSize: 7.5,
              fontWeight: 700,
              letterSpacing: 1.2,
              color: WHITE,
              fitSingleLine: true,
              fitMinScale: 0.4,
            })
            .children(upper(brand.name)),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(WIDE - SIDE + 16 - 112, 240, 112, 26),
                  background: WHITE,
                  padding: 4,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, 104, 18)),
        ),
      ),
      h.background(
        h.layer(
          ...panel(46),
          ...bars(WIDE - EDGE - 150, EDGE + 13, 150, 33),
          Running(h, brand, {
            ...put(SIDE - 16, 40, INNER - 150),
            ...MONO,
            color: WHITE,
            fitSingleLine: true,
            fitMinScale: 0.45,
          }),
        ),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 22, 0], gap: 8 })
        .children(
          Tagline(h, brand, { ...MONO, fontSize: 8 }),
          h.row
            .style({ gap: 18 })
            .children(
              h.view
                .style({ basis: 1, grow: 1, gap: 4 })
                .children(tag("CNPJ", brand.cnpj), tag("SEDE", brand.address)),
              h.view
                .style({ basis: 1, grow: 1, gap: 4 })
                .children(
                  tag("MAIL", brand.contact?.email),
                  tag("FONE", brand.contact?.phone),
                  tag("SITE", brand.contact?.site),
                ),
            ),
        ),
      Foot(h, brand, MONO, { background: ink.primary, height: 1 }),
    ],
  };
};
