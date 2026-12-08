import { Ruler } from "../compose.js";
import type { DitherArt, Style } from "../compose.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  Bar,
  Caption,
  Cnpj,
  Contacts,
  EDGE,
  Foot,
  FULL,
  halves,
  headline,
  inks,
  INNER,
  LegalName,
  Lines,
  Logo,
  MONO,
  Poster,
  put,
  Running,
  SIDE,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const stipple = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const serif = { family: "Plex Serif" } satisfies Style;
  const cell = 1.3;
  const cloud = (
    x: number,
    y: number,
    size: number,
    color: string,
    gamma: number,
    method: DitherArt["method"] = "blueNoise",
  ) =>
    Art(h, at(x, y, size, size), {
      source: { kind: "radial", center: [0.5, 0.5], radius: 0.5 },
      palette: [color, WHITE],
      method,
      cell,
      gamma,
      knockout: true,
      blend: "multiply",
    });
  const top = 196;
  const tall = 230;
  const base = top + tall;
  const shown = headline(brand.name);
  return {
    margins: [86, SIDE, 34, SIDE],
    firstMargins: [base + 58, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Art(h, at(EDGE, top - 20, FULL, tall + 20), {
            source: { kind: "noise", seed: 31, scale: 150, octaves: 4 },
            palette: [ink.soft, WHITE],
            method: "blueNoise",
            cell,
            brightness: 0.34,
            contrast: 0.6,
            knockout: true,
            fade: { angle: -90, from: 0.55, to: 1 },
          }),
          cloud(WIDE - EDGE - 300, base - 300, 300, ink.primary, 0.42),
          cloud(SIDE + 150, base - 150, 150, ink.primary, 0.7),
          cloud(SIDE + 14, base - 96, 92, ink.primary, 0.9),
          cloud(SIDE + 262, base - 236, 70, ink.second, 0.6),
          cloud(SIDE + 96, base - 186, 44, ink.night, 0.5),
          Lines(
            h,
            at(EDGE, base, FULL, 14),
            Ruler({ length: FULL, color: ink.night, unit: FULL / 60 }),
          ),
          h.row
            .style({ ...put(SIDE, base + 16, INNER), gap: 12 })
            .children(
              h.view
                .style({ width: 130, shrink: 0 })
                .children(Cnpj(h, brand, { ...MONO, color: "ink", fontWeight: 700 })),
              h.view
                .style({ width: INNER - 142, shrink: 0 })
                .children(
                  Contacts(h, brand, { ...MONO, fontSize: 6.8, textAlign: "right" }, "  /  "),
                ),
            ),
          Bar(h, { ...at(SIDE, 40, INNER, 0.6), background: ink.night }),
          Caption(h, {
            ...put(SIDE, 47, INNER),
            color: ink.primary,
            fontWeight: 700,
            letterSpacing: 1.2,
          }).children(upper(brand.tagline ?? "Papel timbrado")),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({ ...at(WIDE - SIDE - 110, 44, 110, 18), align: "end", justify: "center" })
                .children(Logo(h, brand.logo, 110, 18)),
          h.view.style({ ...put(SIDE, 66, INNER), gap: 6 }).children(
            Poster(h, halves(shown), INNER, 68, {
              ...serif,
              fontWeight: 500,
              color: ink.night,
              letterSpacing: -1.4,
              lineHeight: 1,
            }),
            LegalName(h, brand, shown, {
              ...serif,
              fontWeight: 600,
              fontSize: 9.5,
              width: INNER * 0.72,
            }),
          ),
        ),
      ),
      h.background(
        h.layer(
          Art(h, at(EDGE, EDGE, FULL, 26), {
            source: { kind: "linear", angle: 0 },
            palette: [ink.primary, WHITE],
            method: "blueNoise",
            cell,
            gamma: 0.45,
            knockout: true,
          }),
          Bar(h, { ...at(EDGE, EDGE + 26, FULL, 0.6), background: ink.night }),
          Running(
            h,
            { ...brand, name: shown },
            {
              ...put(SIDE, 52, INNER),
              ...serif,
              color: ink.night,
              fontWeight: 600,
              letterSpacing: 1,
              fontSize: 8.5,
              fitSingleLine: true,
              fitMinScale: 0.4,
            },
          ),
        ),
      ),
      Foot(h, brand, {}, { background: ink.night, height: 0.6 }),
    ],
  };
};
