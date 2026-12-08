import type { Style } from "../compose.js";
import { brandPrimary, contrastRatio, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  Bar,
  brief,
  Caption,
  EDGE,
  Foot,
  FULL,
  inks,
  INNER,
  Logo,
  Meta,
  MONO,
  Mosaic,
  put,
  Running,
  SIDE,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const charfield = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const tint = mixColor(brandPrimary(brand), WHITE, 0.5);
  const second = brand.colors?.secondary ?? tint;
  const accent = contrastRatio(second, ink.night) >= 4.5 ? second : tint;
  const grey = (amount: number) => mixColor(WHITE, ink.night, amount);
  const shown = brand.name.length > 40 ? brief(brand.name) : brand.name;
  const tall = 300;
  const field = (height: number, gamma: number) => [
    Bar(h, { ...at(EDGE, EDGE, FULL, height), background: ink.night }),
    Mosaic(h, at(EDGE + 3, EDGE + 3, FULL - 6, height - 6), {
      source: { kind: "linear", angle: 127 },
      marks: { kind: "characters", ramp: "%#==+=--=-::..          ", family: "Plex Mono" },
      palette: [accent, grey(0.08), grey(0.3), grey(0.5), grey(0.64), grey(0.72)],
      size: 6,
      pitch: [4.2, 7],
      gamma,
      dither: true,
    }),
  ];
  const small = { fontSize: 6.4, letterSpacing: 1.2 } satisfies Style;
  const tag = h.view
    .style({
      ...at(SIDE - 16, EDGE + 16, 46, 14),
      background: accent,
      justify: "center",
      align: "center",
    })
    .children(
      Caption(h, { ...small, color: ink.night, fontWeight: 700 }).children("FIG. ", h.pageNumber),
    );
  return {
    margins: [88, SIDE, 34, SIDE],
    firstMargins: [tall + EDGE + 22, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...field(tall, 1.25),
          tag,
          h.view
            .style({
              ...at(SIDE + 36, EDGE + 16, 300, 14),
              background: ink.night,
              justify: "center",
              padding: [0, 6, 0, 6],
            })
            .children(
              Caption(h, {
                ...small,
                color: WHITE,
                fitSingleLine: true,
                fitMinScale: 0.4,
              }).children(upper(brand.tagline ?? brand.name)),
            ),
          h.view
            .style({ ...at(SIDE - 16, EDGE + 120, INNER, tall - 120 - 46), justify: "end" })
            .children(
              h.text
                .style({
                  family: "Geist",
                  fontSize: Math.min(56, (INNER * 1.6) / (0.5 * shown.length)),
                  lineHeight: 1.04,
                  letterSpacing: -1.6,
                  color: WHITE,
                })
                .children(shown),
            ),
          Bar(h, { ...at(SIDE - 16, EDGE + tall - 34, FULL - 48, 0.5), background: grey(0.6) }),
          Caption(h, {
            ...put(SIDE - 16, EDGE + tall - 26, FULL - 48),
            ...small,
            color: grey(0.3),
            fitSingleLine: true,
            fitMinScale: 0.4,
          }).children(
            upper(brand.cnpj === undefined ? brand.name : `${brand.name} — CNPJ ${brand.cnpj}`),
          ),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(WIDE - EDGE - 24 - 120, EDGE + 16, 120, 34),
                  background: WHITE,
                  padding: 5,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, 108, 24)),
        ),
      ),
      h.background(
        h.layer(
          ...field(46, 0.7),
          tag,
          h.view
            .style({
              ...at(SIDE + 36, EDGE + 16, 300, 14),
              background: ink.night,
              justify: "center",
              padding: [0, 6, 0, 6],
            })
            .children(
              Running(h, brand, {
                ...MONO,
                ...small,
                color: WHITE,
                fontWeight: 400,
                fitSingleLine: true,
                fitMinScale: 0.4,
              }),
            ),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      Foot(h, brand, MONO, { background: ink.night, height: 1 }),
    ],
  };
};
