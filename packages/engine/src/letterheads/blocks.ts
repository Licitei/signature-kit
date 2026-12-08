import { StepBlocks } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  Bar,
  brief,
  EDGE,
  flat,
  Foot,
  FULL,
  inks,
  INNER,
  LegalName,
  Lines,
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

export const blocks = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const warm = [
    mixColor(ink.second, WHITE, 0.4),
    mixColor(ink.second, WHITE, 0.12),
    mixColor(ink.second, ink.primary, 0.18),
    mixColor(ink.second, ink.primary, 0.55),
    ink.primary,
  ];
  const pick = (column: number, row: number) => (row * 5 + column * 3) % 11;
  const stair = (steps: ReadonlyArray<number>, unit: number) =>
    steps.flatMap((count, row) => {
      const tone = warm[Math.floor((row * warm.length) / steps.length)] ?? ink.primary;
      const next = warm[Math.floor((row * warm.length) / steps.length) + 1] ?? ink.deep;
      const cell = (column: number) =>
        at(WIDE - EDGE - unit * (column + 1), EDGE + unit * row, unit, unit);
      return [
        Lines(
          h,
          at(WIDE - EDGE - unit * count, EDGE + unit * row, unit * count, unit),
          StepBlocks({
            steps: [count],
            unit,
            fills: [tone],
            skip: (column) => pick(column, row) < 2 && column > 0,
          }),
        ),
        ...Array.from({ length: count }, (_, column) =>
          column === 0
            ? undefined
            : pick(column, row) === 0
              ? flat(h, cell(column), next, unit / 4)
              : pick(column, row) === 1
                ? Bar(h, { ...cell(column), background: next })
                : undefined,
        ),
        row < 4 && pick(count, row) % 3 === 0
          ? flat(h, cell(count + 1), tone, unit / 8)
          : undefined,
      ];
    });
  const unit = FULL / 16;
  const shown = brief(brand.name);
  return {
    margins: [92, SIDE, 34, SIDE],
    firstMargins: [334, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...stair([14, 11, 9, 7, 5, 3, 2, 1], unit),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(SIDE, EDGE + unit * 1.5, 120, 40),
                  justify: "center",
                  align: "start",
                })
                .children(Logo(h, brand.logo, 120, 40)),
          h.view.style({ ...put(SIDE, EDGE + unit * 5.2, unit * 11.5), gap: 3 }).children(
            Poster(h, [shown], unit * 11.5, 80, {
              family: "Geist",
              fontWeight: 600,
              letterSpacing: -2.6,
            }),
            LegalName(h, brand, shown, { fontWeight: 600, fontSize: 9, margin: [4, 0, 0, 0] }),
            Tagline(h, brand, { fontSize: 9 }),
          ),
        ),
      ),
      h.background(
        h.layer(
          ...stair([7, 4, 2, 1], unit / 2),
          Running(h, brand, {
            ...put(SIDE, 62, INNER - 44),
            color: "ink",
            fitSingleLine: true,
            fitMinScale: 0.45,
          }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: ink.second, height: 2 }),
    ],
  };
};
