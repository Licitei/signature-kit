import { brandPrimary, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import { Art, at, Bar, EDGE, Foot, FULL, inks, INNER, Logo, Meta, Note, put, Running, SIDE, Tagline, Title, WHITE, WIDE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const nocturne = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const glow = mixColor(brandPrimary(brand), WHITE, 0.74);
  const spark = brand.colors?.secondary ?? glow;
  const sky = (height: number, limb: number) => [
    Bar(h, { ...at(EDGE, EDGE, FULL, height), background: ink.night }),
    Art(h, at(EDGE, EDGE, FULL, height), {
      source: { kind: "linear" },
      palette: [glow, ink.night],
      cell: 1.5,
      contrast: -1,
      brightness: 0.488,
      knockout: true,
    }),
    limb === 0
      ? Bar(h, { ...at(EDGE, EDGE + height - 2, FULL, 2), background: spark })
      : Art(h, at(EDGE, EDGE, FULL, height), {
          source: {
            kind: "radial",
            center: [0.64, 2.2],
            radius: (1.2 * height + limb) / 0.7 / FULL,
          },
          palette: [glow, ink.night],
          cell: 1.5,
          contrast: 4,
          brightness: -1,
          knockout: true,
        }),
  ];
  return {
    margins: [92, SIDE, 34, SIDE],
    firstMargins: [312, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...sky(258, 44),
          Note(h, {
            ...put(SIDE, 50, INNER),
            family: "Plex Mono",
            color: glow,
            letterSpacing: 1.6,
            fontSize: 7,
          }).children(brand.cnpj === undefined ? "" : `CNPJ ${brand.cnpj}`),
          Title(h, brand, 50, INNER, {
            ...put(SIDE, 128, INNER),
            family: "Geist",
            fontWeight: 600,
            color: WHITE,
            letterSpacing: -1.4,
          }),
          Tagline(h, brand, { ...put(SIDE, 194, INNER), fontSize: 10, color: glow }),
          Bar(h, { ...at(SIDE, 226, 44, 2), background: spark }),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(WIDE - SIDE - 132, 38, 132, 40),
                  background: WHITE,
                  borderRadius: 3,
                  padding: 6,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, 118, 28)),
        ),
      ),
      h.background(
        h.layer(...sky(48, 0), Running(h, brand, { ...put(SIDE, 34, INNER), color: WHITE })),
      ),
      h.firstHeader
        .style({ margin: [0, 0, 24, 0] })
        .children(Meta(h, brand, {}, { color: "muted" })),
      Foot(h, brand, {}, { background: ink.night, height: 1.2 }),
    ],
  };
};
