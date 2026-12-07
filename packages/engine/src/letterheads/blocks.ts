import { StepBlocks } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import { at, Bar, EDGE, flat, Foot, inks, INNER, Lines, Logo, Meta, put, Running, SIDE, Tagline, Title, WHITE, WIDE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const blocks = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const unit = 17;
  const tones = [ink.second, mixColor(ink.second, WHITE, 0.5), ink.primary];
  const pick = (column: number, row: number) => (row * 5 + column * 3) % 7;
  const stair = (steps: ReadonlyArray<number>) => {
    const widest = Math.max(...steps);
    return [
      Lines(
        h,
        at(WIDE - EDGE - unit * widest, EDGE, unit * widest, unit * steps.length),
        StepBlocks({
          steps,
          unit,
          fills: tones,
          skip: (column, row) => pick(column, row) % 3 === 0 && pick(column, row) > 0,
        }),
      ),
      ...steps.flatMap((count, row) =>
        Array.from({ length: count }, (_, column) => {
          const box = at(WIDE - EDGE - unit * (column + 1), EDGE + unit * row, unit, unit);
          return pick(column, row) === 3
            ? flat(h, box, ink.primary, unit / 4)
            : pick(column, row) === 6
              ? flat(h, box, ink.second, unit / 8)
              : undefined;
        }),
      ),
    ];
  };
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [262, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...stair([9, 8, 6, 5, 3, 2, 1]),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({ ...at(SIDE, 52, 170, 44), justify: "center", align: "start" })
                .children(Logo(h, brand.logo, 170, 44)),
          Title(h, brand, 50, INNER, {
            ...put(SIDE, 150, INNER),
            family: "Geist",
            fontWeight: 600,
            letterSpacing: -1.7,
            lineHeight: 1,
          }),
          Tagline(h, brand, { ...put(SIDE, 212, INNER), fontSize: 10 }),
          Bar(h, { ...at(SIDE, 238, unit * 3, unit / 4), background: ink.second }),
        ),
      ),
      h.background(
        h.layer(
          ...stair([4, 2, 1]),
          Running(h, brand, { ...put(SIDE, 46, INNER - 90), color: "ink" }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: ink.second, height: 2 }),
    ],
  };
};
