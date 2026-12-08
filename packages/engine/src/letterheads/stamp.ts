import type { Style } from "../compose.js";
import { brandPrimary, contrastRatio, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  Bar,
  BLACK,
  brief,
  Caption,
  EDGE,
  Foot,
  FULL,
  INNER,
  Lines,
  Meta,
  MONO,
  Mosaic,
  Plate,
  put,
  SIDE,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const stamp = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const tint = mixColor(brandPrimary(brand), WHITE, 0.3);
  const glow = contrastRatio(tint, BLACK) >= 6 ? tint : mixColor(brandPrimary(brand), WHITE, 0.6);
  const [head = "", ...tail] = upper(brief(brand.name)).split(" ");
  const rest = tail.join(" ");
  const caps = {
    family: "Geist",
    fontWeight: 500,
    fontSize: 76,
    lineHeight: 1,
    letterSpacing: -3,
    color: "ink",
    fitSingleLine: true,
    fitMinScale: 0.3,
  } satisfies Style;
  const seal = (x: number, y: number, size: number, pitch: number) => [
    Bar(h, { ...at(x, y, size, size), background: BLACK }),
    Mosaic(h, at(x + size * 0.08, y + size * 0.08, size * 0.84, size * 0.84), {
      source: { kind: "noise", seed: 12, scale: size * 0.9, octaves: 2, bands: 5 },
      marks: { kind: "dots" },
      palette: [glow],
      size: pitch * 0.9,
      pitch: [pitch, pitch],
      contrast: 0.4,
    }),
  ];
  const mark = 130;
  const drop = rest === "" ? 70 : 0;
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [308 - drop, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          h.text.style({ ...put(SIDE, 40, INNER - mark - 18), ...caps }).children(head),
          ...seal(WIDE - SIDE - mark, 32, mark, 4.2),
          Lines(h, at(EDGE + 6, EDGE + 6, FULL - 12, 262 - drop), [
            {
              kind: "rect",
              origin: [0.4, 0.4],
              size: [FULL - 12.8, 261.2 - drop],
              radius: 16,
              paint: { stroke: BLACK, strokeWidth: 0.7 },
            },
          ]),
          Caption(h, {
            ...put(SIDE, 126, INNER - mark - 18),
            color: "ink",
            fontSize: 6.6,
            letterSpacing: 0.8,
          }).children(`>>  ${upper(brand.tagline ?? "Documento oficial")}`),
          rest === ""
            ? undefined
            : h.text
                .style({ ...put(SIDE, 170, INNER), ...caps, textAlign: "right" })
                .children(rest),
          Caption(h, {
            ...put(SIDE, 256 - drop, INNER - (brand.logo === undefined ? 0 : 130)),
            color: "ink",
            fontSize: 6.6,
            letterSpacing: 0.8,
            fitSingleLine: true,
            fitMinScale: 0.45,
          }).children(upper(brand.name)),
          Plate(h, brand, WIDE - SIDE - 110, 250 - drop, 110, 18),
        ),
      ),
      h.background(
        h.layer(
          ...seal(SIDE, 34, 30, 2.4),
          h.text
            .style({
              ...put(SIDE + 40, 42, INNER - 40),
              ...caps,
              fontSize: 13,
              letterSpacing: -0.2,
            })
            .children(upper(brand.name)),
          Bar(h, { ...at(SIDE, 70, INNER, 0.8), background: "ink" }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      Foot(h, brand, {}, { background: "ink", height: 0.8 }),
    ],
  };
};
