import { brandPrimary, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  Bar,
  EDGE,
  Foot,
  FULL,
  halves,
  headline,
  inks,
  INNER,
  LegalName,
  Logo,
  Meta,
  Poster,
  put,
  Running,
  SIDE,
  Tagline,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const nocturne = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const glow = mixColor(brandPrimary(brand), WHITE, 0.74);
  const spark = brand.colors?.secondary ?? glow;
  const cell = 1.5;
  const sky = (height: number) => [
    Bar(h, { ...at(EDGE, EDGE, FULL, height), background: ink.night }),
    Art(h, at(EDGE, EDGE, FULL, height), {
      source: { kind: "linear" },
      palette: [glow, ink.night],
      cell,
      contrast: -1,
      brightness: 0.486,
      knockout: true,
    }),
  ];
  const tall = 344;
  const rise = 150;
  const reach = tall * 2.4 - (tall - 72);
  const limb = (
    edge: number,
    level: number,
    palette: ReadonlyArray<string>,
    gamma: number,
    to: number,
  ) =>
    Art(h, at(EDGE, EDGE + tall - rise, FULL, rise), {
      source: {
        kind: "radial",
        center: [0.58, (tall * 2.4 - (tall - rise)) / rise],
        radius: (reach + edge) / level / FULL,
      },
      palette: [...palette],
      cell,
      contrast: 4,
      brightness: -1,
      gamma,
      knockout: true,
      fade: { angle: 270, from: to === 1 ? 0.99 : 0.3, to },
    });
  const shown = headline(brand.name);
  return {
    margins: [96, SIDE, 34, SIDE],
    firstMargins: [tall + EDGE + (shown === brand.name ? 56 : 80), SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...sky(tall),
          limb(20, 0.6, [spark, ink.night], 0.3, 0.95),
          limb(0, 0.6, [glow, ink.night], 0.2, 0.8),
          limb(-2, 0.786, [ink.night, WHITE], 10, 1),
          Poster(
            h,
            halves(shown),
            INNER,
            72,
            { family: "Geist", color: WHITE, letterSpacing: -2 },
            { ...at(SIDE, 92, INNER, 150), justify: "start" },
          ),
          Bar(h, { ...at(SIDE, 66, 44, 3), background: spark }),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(WIDE - SIDE - 132, 38, 132, 40),
                  background: WHITE,
                  borderRadius: 3,
                  padding: 6,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, 118, 28)),
          h.view
            .style({ ...put(SIDE, EDGE + tall + 12, INNER), gap: 2 })
            .children(
              LegalName(h, brand, shown, { fontWeight: 600 }),
              Tagline(h, brand, { fontSize: 9.5, color: "ink" }),
            ),
        ),
      ),
      h.background(
        h.layer(
          ...sky(46),
          Bar(h, { ...at(EDGE, EDGE + 46, FULL, 3), background: spark }),
          h.view
            .style({
              ...at(SIDE - 10, EDGE + 13, INNER + 20, 20),
              background: ink.night,
              justify: "center",
              padding: [0, 10, 0, 10],
            })
            .children(
              Running(
                h,
                { ...brand, name: shown },
                { color: WHITE, fontWeight: 700, fitSingleLine: true, fitMinScale: 0.4 },
              ),
            ),
        ),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 24, 0] })
        .children(Meta(h, brand, {}, { color: "muted" })),
      Foot(h, brand, {}, { background: ink.night, height: 1.2 }),
    ],
  };
};
