import type { DitherArt, Style } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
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
  put,
  Running,
  SIDE,
  upper,
  WHITE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const scanline = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const shown = brief(brand.name);
  const [head = "", ...tail] = upper(shown).split(" ");
  const lines = tail.length === 0 ? [head] : [head, tail.join(" ")];
  const rise = (text: string) => Math.min(128, INNER / (text.length * 0.93));
  const base = 58;
  const sweep = 58;
  const foot = base + sweep;
  const scan = (box: Style, source: DitherArt["source"], art: Partial<DitherArt> = {}) =>
    Art(h, box, {
      source,
      palette: [ink.primary, WHITE],
      method: "halftoneLines",
      cell: 1.1,
      period: 4,
      angle: 90,
      knockout: true,
      ...art,
    });
  const word = (text: string, y: number, height: number) =>
    scan(
      at(SIDE, y, INNER, height),
      { kind: "text", text, family: "Geist", fontWeight: 700, align: "left" },
      { brightness: -0.25 },
    );
  const first = rise(lines[0] ?? "");
  const second = lines[1] === undefined ? 0 : rise(lines[1]) + 14;
  const top = 44;
  const ground = [
    scan(at(EDGE, footTop(foot), FULL, sweep), { kind: "linear", angle: 270 }, { gamma: 1.5 }),
    Bar(h, { ...at(EDGE, footTop(base), FULL, base), background: ink.primary }),
    Imprint(
      h,
      brand,
      put(SIDE, footTop(base) + 9, INNER),
      { color: WHITE },
      { color: mixColor(ink.primary, WHITE, 0.74) },
    ),
  ];
  return {
    margins: [86, SIDE, footMargin(foot), SIDE],
    firstMargins: [top + first + second + 76, SIDE, footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          word(lines[0] ?? "", top, first),
          lines[1] === undefined ? undefined : word(lines[1], top + first + 14, second - 14),
          Bar(h, { ...at(SIDE, top + first + second + 16, 40, 3), background: ink.second }),
          Byline(h, brand, put(SIDE, top + first + second + 30, INNER)),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          scan(at(SIDE, 40, 40, 9), { kind: "linear", angle: 0 }, { gamma: 0.6 }),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE + 50, 41, INNER - 50), color: ink.primary, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
