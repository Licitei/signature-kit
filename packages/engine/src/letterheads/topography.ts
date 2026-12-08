import { brandHeading, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  Bar,
  brief,
  EDGE,
  Hairline,
  inks,
  LegalName,
  Logo,
  Meta,
  NarrowFoot,
  PAGE,
  SIDE,
  Tagline,
  TALL,
  upper,
  WHITE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const topography = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const column = (width: number, size: number) => [
    Art(h, at(EDGE, EDGE, width, PAGE), {
      source: { kind: "noise", seed: 9, scale: 230, octaves: 3, bands: 10 },
      palette: [ink.night, ink.deep, ink.primary, mixColor(ink.primary, WHITE, 0.3)],
      cell: 1.42,
      gamma: 0.7,
    }),
    h.view
      .style({
        ...at(EDGE + width / 2 - (PAGE - 44) / 2, TALL / 2 - size * 0.6, PAGE - 44, size * 1.2),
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
            letterSpacing: -size * 0.02,
            color: WHITE,
            fitSingleLine: true,
            fitMinScale: 0.2,
          })
          .children(upper(brief(brand.name))),
      ),
  ];
  const first = 190;
  const rest = 58;
  const shown = upper(brief(brand.name));
  return {
    margins: [48, SIDE, 34, rest + 30],
    firstMargins: [56, SIDE, 34, first + 30],
    bands: [
      h.firstBackground(h.layer(...column(first - EDGE, 118))),
      h.background(h.layer(...column(rest - EDGE, 26))),
      h.firstHeader.style({ margin: [0, 0, 30, 0], gap: 8 }).children(
        brand.logo === undefined
          ? undefined
          : Logo(h, brand.logo, 150, 40, { margin: [0, 0, 6, 0] }),
        LegalName(h, brand, shown, {
          family: brandHeading(brand),
          fontWeight: 700,
          fontSize: brand.name.length > 60 ? 13 : 19,
          lineHeight: 1.14,
        }),
        Tagline(h, brand),
        Bar(h, { background: ink.deep, height: 2, width: 40, margin: [6, 0, 4, 0] }),
        Meta(h, brand),
      ),
      h.header.style({ margin: [0, 0, 22, 0] }).children(Hairline(h, { margin: [10, 0, 0, 0] })),
      NarrowFoot(h, brand, {}, { background: ink.deep, height: 0.8 }),
    ],
  };
};
