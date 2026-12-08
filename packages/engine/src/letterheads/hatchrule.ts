import { LineField } from "../compose.js";
import type { Style } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Address,
  Art,
  at,
  Bar,
  BLACK,
  brief,
  Contacts,
  EDGE,
  FULL,
  halves,
  inks,
  INNER,
  Legal,
  Lines,
  MONO,
  PageOf,
  Plate,
  put,
  SIDE,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const hatchrule = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const warm = mixColor(mixColor(ink.second, BLACK, 0.3), WHITE, 0.4);
  const italic = { family: "Plex Serif", fontStyle: "italic", fontWeight: 400 } satisfies Style;
  const hatch = (y: number, tall = 8) => [
    Bar(h, { ...at(EDGE, y, FULL, 0.5), background: ink.deep }),
    Lines(
      h,
      at(EDGE, y + 0.5, FULL, tall),
      LineField({ size: [FULL, tall], spacing: 2.8, angle: 135, color: ink.deep, width: 0.45 }),
    ),
    Bar(h, { ...at(EDGE, y + tall + 0.5, FULL, 0.5), background: ink.deep }),
  ];
  const words = brand.name.length <= 40 ? halves(brand.name) : halves(brief(brand.name));
  const size = words.length === 1 ? 86 : 58;
  const facts = [
    ["CNPJ", brand.cnpj],
    ["Telefone", brand.contact?.phone],
    ["Correio eletrônico", brand.contact?.email],
    ["Sítio", brand.contact?.site],
  ].flatMap(([label, value]) =>
    label === undefined || value === undefined ? [] : [{ label, value }],
  );
  const name = 96;
  const rule = name + words.length * size + 44;
  const stats = facts.length === 0 ? 0 : 58;
  const end = rule + 9 + stats;
  return {
    margins: [86, SIDE, 44, SIDE],
    firstMargins: [end + (stats === 0 ? 20 : 34), SIDE, 44, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Art(h, at(EDGE, EDGE, FULL, rule - EDGE), {
            source: { kind: "noise", seed: 11, scale: 40, octaves: 3 },
            palette: [warm, WHITE],
            method: "blueNoise",
            cell: 1.4,
            contrast: -0.8,
            brightness: 0.44,
            knockout: true,
          }),
          ...hatch(EDGE),
          h.text
            .style({ ...put(SIDE, 46, INNER - 160), ...italic, fontSize: 11, color: "ink" })
            .children(brand.tagline ?? ""),
          Plate(h, brand, WIDE - SIDE - 140, 40, 140, 40),
          ...words.map((text, index) =>
            h.text
              .style({
                ...put(SIDE, name + index * size, INNER),
                family: "Plex Serif",
                fontWeight: 400,
                fontSize: size,
                lineHeight: 1,
                letterSpacing: -1.6,
                color: "ink",
                fitSingleLine: true,
                fitMinScale: 0.3,
              })
              .children(text),
          ),
          words.join(" ") === brand.name
            ? undefined
            : h.text
                .style({
                  ...put(SIDE, name + words.length * size + 8, INNER),
                  ...italic,
                  fontSize: 9.5,
                  lineHeight: 1.3,
                  color: "ink",
                })
                .children(brand.name),
          ...hatch(rule),
          facts.length === 0
            ? undefined
            : h.row.style({ ...at(EDGE, rule + 9, FULL, stats) }).children(
                ...facts.map(({ label, value }, index) =>
                  h.view
                    .style({
                      basis: 1,
                      grow: 1,
                      gap: 4,
                      padding: [15, 8, 0, 8],
                      ...(index === 0 ? {} : { borderColor: ink.deep, borderLeftWidth: 0.5 }),
                    })
                    .children(
                      h.text
                        .style({
                          ...MONO,
                          fontSize: 10.5,
                          color: "ink",
                          textAlign: "center",
                          fitSingleLine: true,
                          fitMinScale: 0.5,
                        })
                        .children(value),
                      h.text
                        .style({ ...italic, fontSize: 8.5, color: "muted", textAlign: "center" })
                        .children(label),
                    ),
                ),
              ),
          ...(facts.length === 0 ? [] : hatch(end)),
        ),
      ),
      h.background(
        h.layer(
          ...hatch(EDGE),
          h.text
            .style({
              ...put(SIDE, 42, INNER - 120),
              ...italic,
              fontSize: 12,
              color: "ink",
              fitSingleLine: true,
              fitMinScale: 0.4,
            })
            .children(brand.name),
          h.text
            .style({
              ...put(WIDE - SIDE - 110, 45, 110),
              ...MONO,
              fontSize: 7.4,
              color: "muted",
              textAlign: "right",
            })
            .children("folha ", h.pageNumber, " de ", h.totalPages),
          Bar(h, { ...at(SIDE, 64, INNER, 0.5), background: ink.deep }),
        ),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 20, 0] })
        .children(Address(h, brand, { ...italic, fontSize: 9, textAlign: "center" })),
      h.footer
        .style({ margin: [14, 0, 0, 0] })
        .children(
          Lines(
            h,
            { width: INNER, height: 6, margin: [0, 0, 8, 0] },
            LineField({ size: [INNER, 6], spacing: 2.8, angle: 135, color: ink.deep, width: 0.45 }),
          ),
          Legal(h, brand, { ...italic, fontSize: 8.5 }),
          Contacts(h, brand, MONO),
          PageOf(h, { ...MONO, textAlign: "right", margin: [-10, 0, 0, 0] }),
        ),
    ],
  };
};
