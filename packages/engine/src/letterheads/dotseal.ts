import { DotGrid, HalftoneDots, sphereShade } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  Bar,
  brief,
  Foot,
  Hairline,
  halves,
  inks,
  INNER,
  LegalName,
  Lines,
  Meta,
  MONO,
  Plate,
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

export const dotseal = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const glow = ink.second;
  const seal = (x: number, y: number, size: number, spacing: number) => {
    const orb = size * 0.84;
    const inset = (size - orb) / 2;
    return [
      Bar(h, { ...at(x, y, size, size), background: ink.night }),
      Lines(
        h,
        at(x, y, size, size),
        DotGrid({ size: [size, size], spacing, radius: 0.6, color: ink.soft, opacity: 0.5 }),
      ),
      Lines(h, at(x + inset, y + inset, orb, orb), [
        ...HalftoneDots({
          size: [orb, orb],
          spacing,
          angle: 0,
          color: glow,
          maxRadius: spacing * 0.47,
          steps: spacing > 5 ? 5 : 3,
          tone: sphereShade({ ambient: 0.05 }),
        }),
        ...HalftoneDots({
          size: [orb, orb],
          spacing,
          angle: 0,
          color: mixColor(glow, WHITE, 0.7),
          maxRadius: spacing * 0.34,
          steps: 3,
          tone: sphereShade({
            light: [0, 0, 1],
            ambient: -0.35,
            radius: 0.3,
            center: [0.36, 0.34],
          }),
        }),
      ]),
    ];
  };
  const plate = 204;
  const rest = INNER - plate - 22;
  const shown = brief(brand.name);
  return {
    margins: [92, SIDE, 34, SIDE],
    firstMargins: [276, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...seal(SIDE, 40, plate, 6.375),
          Plate(h, brand, WIDE - SIDE - 120, 40, 120, 30),
          h.view
            .style({ ...at(SIDE + plate + 22, 40, rest, plate), justify: "end", gap: 5 })
            .children(
              Poster(h, halves(shown), rest, brand.logo === undefined ? 84 : 62, {
                family: "Geist",
                fontWeight: 600,
                letterSpacing: -2,
              }),
              LegalName(h, brand, shown, { ...MONO, fontSize: 7.4, margin: [4, 0, 0, 0] }),
              Tagline(h, brand, { ...MONO, fontSize: 7.4 }),
            ),
        ),
      ),
      h.background(
        h.layer(
          ...seal(SIDE, 34, 36, 4),
          Running(h, brand, {
            ...put(SIDE + 48, 48, INNER - 48),
            ...MONO,
            color: "ink",
            fitSingleLine: true,
            fitMinScale: 0.45,
          }),
        ),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 22, 0], gap: 8 })
        .children(Hairline(h, { background: ink.night, height: 1 }), Meta(h, brand, {}, MONO)),
      Foot(h, brand, MONO, { background: ink.night, height: 1 }),
    ],
  };
};
