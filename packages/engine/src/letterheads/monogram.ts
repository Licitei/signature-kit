import type { DitherArt, Style } from "../compose.js";
import { initials, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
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
  put,
  SIDE,
  WHITE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const monogram = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const [head = "", ...tail] = brief(brand.name).split(" ");
  const rest = tail.join(" ");
  const tall = 286;
  const band = 46;
  const foot = band + 52;
  const heavy = {
    family: "Geist",
    fontWeight: 700,
    fontSize: 88,
    lineHeight: 0.98,
    letterSpacing: -3,
    color: ink.night,
    fitSingleLine: true,
    fitMinScale: 0.3,
  } satisfies Style;
  const glyphs = (box: Style, source: DitherArt["source"]) =>
    Mosaic(h, box, {
      source,
      marks: { kind: "characters", ramp: "&&&&&&%%++:  ", family: "Plex Mono", fontWeight: 700 },
      palette: [0.42, 0.42, 0.58, 0.72].map((amount) => mixColor(ink.primary, WHITE, amount)),
      size: 5.6,
      pitch: [3.36, 5.9],
    });
  const letters = {
    kind: "text",
    text: initials(brand.name),
    family: "Geist",
    fontWeight: 700,
  } satisfies DitherArt["source"];
  const ground = [
    Imprint(h, brand, put(SIDE, footTop(foot), INNER)),
    glyphs(at(EDGE, footTop(band), FULL, band), { kind: "linear", angle: 270 }),
  ];
  return {
    margins: [86, SIDE, footMargin(foot), SIDE],
    firstMargins: [EDGE + tall + 64, SIDE, footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          glyphs(at(EDGE, EDGE, FULL, tall), { ...letters, align: "center" }),
          h.text.style({ ...put(SIDE, EDGE + 6, INNER), ...heavy }).children(head),
          rest === ""
            ? undefined
            : h.view
                .style({ ...at(SIDE, EDGE + tall - 92, INNER, 100), justify: "end" })
                .children(h.text.style({ ...heavy, textAlign: "right" }).children(rest)),
          Byline(h, brand, put(SIDE, EDGE + tall + 22, INNER)),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          glyphs(at(SIDE, 34, 44, 24), { ...letters, align: "left" }),
          h.text
            .style({
              ...put(SIDE + 54, 38, INNER - 54),
              ...heavy,
              fontSize: 13,
              letterSpacing: -0.4,
            })
            .children(brief(brand.name)),
          ...ground,
        ),
      ),
    ],
  };
};
