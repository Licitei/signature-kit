import type { Style } from "../compose.js";
import type { Brand } from "../letterheads.js";
import { Art, at, Bar, Cnpj, Contacts, EDGE, inks, Logo, NarrowFoot, PAGE, photoSource, put, Running, SIDE, upper, WHITE, WIDE } from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const editorial = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const serif = { family: "Plex Serif" } satisfies Style;
  const column = (width: number) =>
    Art(h, at(WIDE - EDGE - width, EDGE, width, PAGE), {
      source:
        artwork.photo === undefined
          ? { kind: "noise", seed: 42, scale: 260, octaves: 5 }
          : photoSource(artwork.photo),
      palette: [ink.deep, ink.soft, WHITE],
      method: "atkinson",
      cell: 1.25,
      contrast: artwork.photo === undefined ? 1.3 : 0.15,
    });
  const first = 170;
  const rest = 46;
  const rule = (height: number, margin: Style["margin"]) =>
    Bar(h, { background: "ink", height, margin });
  return {
    margins: [76, rest + EDGE + 28, 34, SIDE],
    firstMargins: [44, first + EDGE + 28, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          column(first),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(WIDE - EDGE - first + 14, 34, first - 28, 54),
                  background: WHITE,
                  padding: 8,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, first - 44, 38)),
        ),
      ),
      h.background(
        h.layer(
          column(rest),
          Bar(h, { ...at(SIDE, 44, WIDE - rest - SIDE - EDGE - 28, 0.5), background: "ink" }),
          Running(h, brand, {
            ...put(SIDE, 52, WIDE - rest - SIDE - EDGE - 28),
            ...serif,
            color: "ink",
            letterSpacing: 2,
          }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 26, 0] }).children(
        rule(2.2, 0),
        rule(0.5, [2.4, 0, 9, 0]),
        h.text
          .style({
            ...serif,
            fontSize: 7.2,
            letterSpacing: 2.2,
            color: "ink",
            fontWeight: 600,
            fitSingleLine: true,
            fitMinScale: 0.5,
          })
          .children(upper(brand.tagline ?? "Papel timbrado")),
        h.text
          .style({
            ...serif,
            fontWeight: 500,
            fontSize: Math.min(42, Math.max(15, 1180 / brand.name.length)),
            lineHeight: 1.04,
            letterSpacing: -0.6,
            color: "ink",
            margin: [12, 0, 14, 0],
          })
          .children(brand.name),
        rule(0.5, [0, 0, 6, 0]),
        h.row
          .style({ gap: 10 })
          .children(
            Cnpj(h, brand, { ...serif, color: "ink", fontWeight: 600, shrink: 0 }),
            h.view
              .style({ basis: 1, grow: 1 })
              .children(Contacts(h, brand, { ...serif, textAlign: "right" }, "  ·  ")),
          ),
        rule(0.5, [6, 0, 0, 0]),
      ),
      NarrowFoot(h, brand, serif, { background: "ink" }),
    ],
  };
};
