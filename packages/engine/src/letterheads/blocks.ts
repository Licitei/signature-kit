import { StepBlocks } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  brief,
  Byline,
  EDGE,
  footMargin,
  footTop,
  FULL,
  halves,
  Imprint,
  inks,
  Lines,
  Poster,
  put,
  Running,
  SIDE,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const blocks = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const fills = [
    mixColor(ink.second, WHITE, 0.5),
    ink.second,
    ink.primary,
    mixColor(ink.second, WHITE, 0.78),
    mixColor(ink.primary, WHITE, 0.62),
  ];
  const shown = brief(brand.name);
  const unit = FULL / 14;
  const small = unit / 2;
  const foot = small * 3 + 10;
  const stair = [7, 6, 4, 3, 2, 1];
  const ground = [
    Lines(
      h,
      at(EDGE, footTop(small * 3), small * 28, small * 3),
      StepBlocks({ steps: [28, 3, 1], unit: small, fills, corner: "bottomLeft" }),
    ),
    Imprint(h, brand, put(EDGE + small * 4, footTop(foot), WIDE - SIDE - EDGE - small * 4)),
  ];
  return {
    margins: [86, SIDE, footMargin(foot), SIDE],
    firstMargins: [EDGE + unit * 6 + 34, SIDE, footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Lines(
            h,
            at(WIDE - EDGE - unit * 7, EDGE, unit * 7, unit * 6),
            StepBlocks({ steps: stair, unit, fills }),
          ),
          h.view.style({ ...put(SIDE, 78, 300), gap: 14 }).children(
            Poster(h, halves(shown), 300, 54, {
              family: "Geist",
              color: ink.night,
              letterSpacing: -1.8,
            }),
            Byline(h, brand, { width: 250 }),
          ),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          Lines(
            h,
            at(WIDE - EDGE - small * 3, EDGE, small * 3, small * 2),
            StepBlocks({ steps: [3, 1], unit: small, fills }),
          ),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE, 44, 300), color: ink.night, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
