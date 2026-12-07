import { initials } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import { at, Bar, Foot, inks, INNER, Logo, Meta, MONO, Mosaic, photoSource, put, Running, SIDE, Tagline, Title } from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const emblem = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const wide = 133.2;
  const badge = Mosaic(h, at(SIDE, 42, wide, 102), {
    source:
      artwork.photo === undefined
        ? {
            kind: "text",
            text: initials(brand.name),
            family: "Geist",
            fontWeight: 700,
            align: "center",
          }
        : photoSource(artwork.photo),
    marks: { kind: "characters", ramp: "@%#*+=-:. ", family: "Plex Mono", fontWeight: 700 },
    palette: [ink.deep, ink.primary, ink.primary, ink.soft],
    size: 6.2,
    pitch: [3.7, 6],
    contrast: artwork.photo === undefined ? 0 : 0.3,
    dither: artwork.photo !== undefined,
  });
  const rest = INNER - wide - 20;
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [186, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          badge,
          Title(h, brand, 40, rest, {
            ...put(SIDE + wide + 20, 50, rest),
            family: "Geist",
            letterSpacing: -1.3,
            lineHeight: 1.02,
          }),
          Tagline(h, brand, { ...put(SIDE + wide + 20, 104, rest), fontSize: 9.5 }),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({ ...at(SIDE + wide + 20, 120, 130, 24), justify: "center", align: "start" })
                .children(Logo(h, brand.logo, 130, 24)),
          Bar(h, { ...at(SIDE, 160, INNER, 3), background: "ink" }),
        ),
      ),
      h.background(
        h.layer(
          Bar(h, { ...at(SIDE, 62, INNER, 3), background: "ink" }),
          Running(h, brand, { ...put(SIDE, 46, INNER), ...MONO, color: "ink" }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      Foot(h, brand, MONO, { background: "ink", height: 1.4 }),
    ],
  };
};
