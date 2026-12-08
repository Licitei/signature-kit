import { WindowFrame } from "../compose.js";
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
  Lines,
  PAGE,
  PixelText,
  put,
  SIDE,
  upper,
  WHITE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const window = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const shown = brief(brand.name);
  const bar = 26;
  const foot = 72;
  const drop = 5;
  const wide = FULL - drop;
  const tall = PAGE - drop;
  const pane = [
    Bar(h, { ...at(EDGE + drop, EDGE + tall, wide, drop), background: ink.second }),
    Bar(h, { ...at(EDGE + wide, EDGE + drop, drop, tall), background: ink.second }),
    Lines(
      h,
      at(EDGE, EDGE, wide, tall),
      WindowFrame({ size: [wide, tall], bar, status: foot, color: ink.night }),
    ),
    h.row
      .style({
        ...at(EDGE + 60, EDGE + 4, wide - 120, bar - 8),
        justify: "center",
        align: "center",
      })
      .children(
        h.view.style({ background: WHITE, padding: [3, 12, 3, 12], shrink: 0 }).children(
          h.text
            .style({
              family: "Geist",
              fontSize: 9.5,
              fontWeight: 700,
              color: ink.night,
              lineHeight: 1,
            })
            .children(shown),
        ),
      ),
    Imprint(h, brand, put(SIDE, footTop(foot) - drop + 9, INNER - drop)),
    ...Array.from({ length: 4 }, (_, line) =>
      Bar(h, {
        ...at(EDGE + 8, footTop(14) - drop + line * 3, wide - 16, 1),
        background: ink.night,
      }),
    ),
  ];
  const size = Math.min(96, (INNER / (shown.length * 0.62)) * 1);
  return {
    margins: [EDGE + bar + 34, SIDE, footMargin(foot), SIDE],
    firstMargins: [EDGE + bar + size + 112, SIDE, footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...pane,
          PixelText(
            h,
            at(SIDE, EDGE + bar + 34, INNER - drop, size),
            { kind: "text", text: upper(shown), family: "Geist", fontWeight: 700, align: "left" },
            2.6,
            ink.night,
          ),
          Byline(h, brand, put(SIDE, EDGE + bar + size + 52, INNER - drop)),
        ),
      ),
      h.background(h.layer(...pane)),
    ],
  };
};
