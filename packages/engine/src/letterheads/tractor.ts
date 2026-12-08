import { FeedHoles, LineField, RuleLine } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  Bar,
  BLACK,
  brief,
  EDGE,
  Footer,
  FULL,
  halves,
  inks,
  INNER,
  Lines,
  Meta,
  MONO,
  PAGE,
  PixelText,
  Plate,
  put,
  SIDE,
  Tagline,
  TALL,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const tractor = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const strip = 23;
  const grey = mixColor(BLACK, WHITE, 0.55);
  const sides = Lines(
    h,
    at(EDGE, EDGE, FULL, PAGE),
    FeedHoles({ size: [FULL, PAGE], strip, color: grey }),
  );
  const pitch = 3.2;
  const words = halves(upper(brief(brand.name)));
  const paper = FULL - strip * 2;
  const bars = 192;
  const dotted = (y: number, weight = 1.9) =>
    Lines(
      h,
      at(SIDE, y, INNER, 4),
      RuleLine({ length: INNER, color: ink.deep, weight, style: "dotted", pitch: 2.6 }),
    );
  const tear = (y: number) =>
    Lines(
      h,
      at(EDGE, y, FULL, 2),
      RuleLine({ length: FULL, color: grey, weight: 0.5, style: "dashed", pitch: 5.2 }),
    );
  const logo = brand.logo === undefined ? 0 : 150;
  const rows =
    words.length === 1
      ? [[52, 128, INNER - logo]]
      : [
          [44, 86, INNER - logo],
          [138, 62, INNER],
        ];
  return {
    margins: [84, SIDE, 40, SIDE],
    firstMargins: [282, SIDE, 40, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Lines(
            h,
            at(EDGE + strip, EDGE + 12, paper, bars),
            LineField({ size: [paper, bars], spacing: 24, width: 12, color: ink.pale }),
          ),
          sides,
          tear(TALL - EDGE - 12),
          ...words.map((text, index) =>
            PixelText(
              h,
              at(SIDE, rows[index]?.[0] ?? 44, rows[index]?.[2] ?? INNER, rows[index]?.[1] ?? 80),
              { kind: "text", text, family: "Geist", fontWeight: 700 },
              pitch,
              ink.deep,
              { kind: "dots" },
              pitch * 0.94,
            ),
          ),
          brand.logo === undefined
            ? undefined
            : Bar(h, {
                ...at(WIDE - SIDE - 138, 46, 138, 60),
                background: WHITE,
                borderColor: grey,
                borderWidth: 0.5,
              }),
          Plate(h, brand, WIDE - SIDE - 130, 54, 122, 44),
          h.text
            .style({
              ...put(SIDE, 224, INNER),
              ...MONO,
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: 0.8,
              color: "ink",
              fitSingleLine: true,
              fitMinScale: 0.4,
            })
            .children(upper(brand.name)),
          dotted(246),
          dotted(251.5),
        ),
      ),
      h.background(
        h.layer(
          sides,
          tear(TALL - EDGE - 12),
          PixelText(
            h,
            at(SIDE, 36, 250, 20),
            { kind: "text", text: upper(brief(brand.name)), family: "Geist", fontWeight: 700 },
            1.6,
            ink.deep,
            { kind: "dots" },
            1.5,
          ),
          dotted(62),
        ),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 22, 0], gap: 6 })
        .children(Tagline(h, brand, { ...MONO, fontSize: 8 }), Meta(h, brand, {}, MONO)),
      h.footer
        .style({ margin: [14, 0, 0, 0], ...MONO })
        .children(
          Lines(
            h,
            { width: INNER, height: 4, margin: [0, 0, 7, 0] },
            RuleLine({ length: INNER, color: ink.deep, weight: 1.9, style: "dotted", pitch: 2.6 }),
          ),
          Footer(h, brand),
        ),
    ],
  };
};
