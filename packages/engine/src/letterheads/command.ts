import { Ruler } from "../compose.js";
import { initials, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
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
  Meta,
  MONO,
  Mosaic,
  PAGE,
  put,
  Running,
  SIDE,
  Tagline,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const command = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const cream = "#f2ecdd";
  const coal = "#26241f";
  const shown = brand.name.length > 40 ? brief(brand.name) : brand.name;
  const slug = `${brand.name
    .toLocaleLowerCase("pt-BR")
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "")}·`;
  const tall = 312;
  const side = Lines(
    h,
    at(EDGE + 6, EDGE + 8, 14, PAGE - 16),
    Ruler({ length: PAGE - 16, color: coal, vertical: true }),
  );
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [tall + EDGE + 22, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Bar(h, { ...at(EDGE, EDGE, FULL, tall), background: cream }),
          Bar(h, { ...at(EDGE, EDGE + tall - 3, FULL, 3), background: ink.second }),
          side,
          Mosaic(h, at(EDGE + 150, EDGE + 8, FULL - 158, 196), {
            source: { kind: "noise", seed: 4, scale: 120, octaves: 2 },
            marks: { kind: "characters", ramp: "=~+~~-      ", family: "Plex Mono" },
            palette: [mixColor(coal, cream, 0.72)],
            size: 5.2,
            pitch: [3.12, 5.6],
            contrast: 0.8,
          }),
          Mosaic(h, at(WIDE - EDGE - 22 - 420, EDGE + 20, 420, 162), {
            source: {
              kind: "text",
              text: initials(brand.name),
              family: "Geist",
              fontWeight: 700,
              align: "right",
            },
            marks: { kind: "sequence", text: slug, family: "Plex Mono", fontWeight: 700 },
            palette: [coal],
            size: 5.2,
            pitch: [3.12, 5.6],
            threshold: 0.5,
          }),
          Bar(h, { ...at(SIDE, EDGE + 24, 30, 5), background: ink.second }),
          Tagline(h, brand, { ...put(SIDE, EDGE + 40, 120), ...MONO, fontSize: 7, color: coal }),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({ ...at(SIDE, EDGE + 76, 110, 40), justify: "end", align: "start" })
                .children(Logo(h, brand.logo, 110, 30)),
          h.view
            .style({ ...at(SIDE, EDGE + 200, FULL - 62, tall - 200 - 16), justify: "end" })
            .children(
              h.text
                .style({
                  family: "Geist",
                  fontWeight: 600,
                  fontSize: Math.min(48, ((FULL - 62) * 1.6) / (0.5 * shown.length)),
                  lineHeight: 1.03,
                  letterSpacing: -1.6,
                  color: coal,
                })
                .children(shown),
            ),
        ),
      ),
      h.background(
        h.layer(
          Bar(h, { ...at(EDGE, EDGE, FULL, 44), background: cream }),
          side,
          Bar(h, { ...at(SIDE, EDGE + 13, 18, 4), background: ink.second }),
          Running(h, brand, { ...put(SIDE, EDGE + 23, INNER), color: coal }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: coal, height: 0.6 }),
    ],
  };
};
