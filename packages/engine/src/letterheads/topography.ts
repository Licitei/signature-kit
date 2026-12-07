import { brandHeading } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import { Art, at, Bar, EDGE, Hairline, inks, Logo, Meta, NarrowFoot, PAGE, SIDE, Tagline, TALL, upper, WHITE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const topography = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const relief = (x: number, width: number) =>
    Art(h, at(x, EDGE, width, PAGE), {
      source: { kind: "noise", seed: 9, scale: 210, octaves: 3, bands: 9 },
      palette: [ink.deep, ink.primary, ink.soft, WHITE],
      cell: 1.3,
      gamma: 0.85,
    });
  const spine = (width: number, size: number) => [
    Bar(h, { ...at(EDGE, EDGE, width, PAGE), background: ink.deep }),
    h.view
      .style({
        ...at(EDGE + width / 2 - 330, TALL / 2 - size * 0.62, 660, size * 1.24),
        rotate: -90,
        justify: "center",
      })
      .children(
        h.text
          .style({
            family: "Geist",
            fontWeight: 700,
            fontSize: size,
            lineHeight: 1,
            letterSpacing: size * 0.04,
            color: WHITE,
            fitSingleLine: true,
            fitMinScale: 0.25,
          })
          .children(upper(brand.name)),
      ),
  ];
  const first = 176;
  const rest = 62;
  return {
    margins: [48, SIDE, 34, rest + 34],
    firstMargins: [56, SIDE, 34, first + 34],
    bands: [
      h.firstBackground(h.layer(relief(EDGE + 54, first - EDGE - 54), ...spine(54, 30))),
      h.background(h.layer(relief(EDGE + 22, rest - EDGE - 22), ...spine(22, 9))),
      h.firstHeader.style({ margin: [0, 0, 30, 0], gap: 8 }).children(
        brand.logo === undefined
          ? undefined
          : Logo(h, brand.logo, 150, 40, { margin: [0, 0, 6, 0] }),
        h.text
          .style({
            family: brandHeading(brand),
            fontWeight: 700,
            fontSize: brand.name.length > 60 ? 13 : 19,
            lineHeight: 1.14,
            color: "ink",
          })
          .children(brand.name),
        Tagline(h, brand),
        Bar(h, { background: ink.deep, height: 2, width: 40, margin: [6, 0, 4, 0] }),
        Meta(h, brand),
      ),
      h.header.style({ margin: [0, 0, 22, 0] }).children(Hairline(h, { margin: [10, 0, 0, 0] })),
      NarrowFoot(h, brand, {}, { background: ink.deep, height: 0.8 }),
    ],
  };
};
