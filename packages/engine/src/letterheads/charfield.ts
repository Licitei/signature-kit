import type { Style } from "../compose.js";
import { contrastRatio, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  Bar,
  brief,
  Byline,
  EDGE,
  footMargin,
  footTop,
  FULL,
  Imprint,
  inks,
  INNER,
  Mosaic,
  Poster,
  put,
  Running,
  SIDE,
  WHITE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const charfield = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const accent = contrastRatio(ink.second, ink.night) >= 4.5 ? ink.second : ink.soft;
  const grey = (amount: number) => mixColor(WHITE, ink.night, amount);
  const shown = brief(brand.name);
  const tall = 262;
  const base = 58;
  const strip = 38;
  const foot = base + strip;
  const field = (box: Style, angle: number, gamma: number) =>
    Mosaic(h, box, {
      source: { kind: "linear", angle },
      marks: { kind: "characters", ramp: "%#==+=--=-::..          ", family: "Plex Mono" },
      palette: [accent, grey(0.08), grey(0.3), grey(0.5), grey(0.64), grey(0.72)],
      size: 6,
      pitch: [4.2, 7],
      gamma,
      dither: true,
    });
  const ground = [
    Bar(h, { ...at(EDGE, footTop(foot), FULL, foot), background: ink.night }),
    field(at(EDGE + 3, footTop(foot) + 3, FULL - 6, strip - 3), 180, 1.5),
    Imprint(h, brand, put(SIDE, footTop(base) + 7, INNER), { color: WHITE }, { color: grey(0.34) }),
  ];
  return {
    margins: [86, SIDE, footMargin(foot), SIDE],
    firstMargins: [EDGE + tall + 78, SIDE, footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Bar(h, { ...at(EDGE, EDGE, FULL, tall), background: ink.night }),
          field(at(EDGE + 3, EDGE + 3, FULL - 6, tall - 6), 127, 1.35),
          Bar(h, { ...at(SIDE, EDGE + tall - 112, 18, 4), background: accent }),
          Poster(
            h,
            [shown],
            INNER,
            68,
            { family: "Geist", fontWeight: 500, color: WHITE, letterSpacing: -2 },
            put(SIDE, EDGE + tall - 96, INNER),
          ),
          Byline(h, brand, put(SIDE, EDGE + tall + 22, INNER)),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          Bar(h, { ...at(SIDE, 42, 18, 4), background: ink.night }),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE + 28, 40, INNER - 28), color: ink.night, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
