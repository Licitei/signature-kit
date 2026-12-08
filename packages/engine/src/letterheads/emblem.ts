import { brandPrimary, initials, mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  Bar,
  brief,
  Caption,
  EDGE,
  Foot,
  FULL,
  INNER,
  Meta,
  MONO,
  Mosaic,
  photoSource,
  Plate,
  put,
  Running,
  SIDE,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const emblem = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const screen = "#0b0b0d";
  const grey = (amount: number) => mixColor(WHITE, screen, amount);
  const glow = mixColor(brandPrimary(brand), WHITE, 0.4);
  const tall = 240;
  const rail = (x: number, seed: number) =>
    Mosaic(h, at(x, EDGE + 10, 41, tall - 20), {
      source: { kind: "noise", seed, scale: 34, octaves: 2 },
      marks: { kind: "characters", ramp: "=+x=+x:·  ", family: "Plex Mono", fontWeight: 700 },
      palette: [glow],
      size: 6.4,
      pitch: [6.8, 7.8],
      contrast: 1.2,
    });
  const face = { family: "Plex Mono", fontWeight: 700 };
  const picture = Mosaic(
    h,
    at(EDGE + 62, EDGE + 12, FULL - 124, tall - 24),
    artwork.photo === undefined
      ? {
          source: {
            kind: "text",
            text: initials(brand.name),
            family: "Geist",
            fontWeight: 700,
            align: "center",
          },
          marks: { kind: "characters", ramp: "@@%#*+=-:.  ", ...face },
          palette: [grey(0.12), grey(0.2), grey(0.4), grey(0.55)],
          size: 6.2,
          pitch: [3.72, 6.2],
        }
      : {
          source: photoSource(artwork.photo),
          marks: { kind: "characters", ramp: "  .:-=+*#%@@", ...face },
          palette: [grey(0.72), grey(0.6), grey(0.42), grey(0.22), WHITE],
          size: 5.2,
          pitch: [3.12, 5.2],
          contrast: 0.45,
          brightness: -0.04,
          gamma: 0.8,
        },
  );
  const shown = brief(brand.name);
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [tall + 138, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Bar(h, { ...at(EDGE, EDGE, FULL, tall), background: screen }),
          rail(EDGE + 10, 3),
          rail(WIDE - EDGE - 51, 8),
          picture,
          h.view.style({ ...at(SIDE, EDGE + tall + 8, INNER, 74), justify: "end" }).children(
            h.text
              .style({
                family: "Geist",
                fontWeight: 700,
                fontSize: 70,
                lineHeight: 1,
                letterSpacing: -3,
                color: "ink",
                fitSingleLine: true,
                fitMinScale: 0.3,
              })
              .children(shown),
          ),
          Bar(h, { ...at(SIDE, EDGE + tall + 90, INNER, 3), background: "ink" }),
          Caption(h, {
            ...put(SIDE, EDGE + tall + 99, INNER - (brand.logo === undefined ? 0 : 130)),
            color: "ink",
            fontSize: 7,
            fitSingleLine: true,
            fitMinScale: 0.45,
          }).children(
            upper(
              brand.tagline === undefined
                ? brand.name
                : brand.name.length > 48
                  ? brand.tagline
                  : `${brand.name} — ${brand.tagline}`,
            ),
          ),
          Plate(h, brand, WIDE - SIDE - 110, EDGE + tall + 97, 110, 18),
        ),
      ),
      h.background(
        h.layer(
          Bar(h, { ...at(EDGE, EDGE, FULL, 38), background: screen }),
          Mosaic(h, at(EDGE + 10, EDGE + 7, FULL - 20, 24), {
            source: { kind: "noise", seed: 3, scale: 34, octaves: 2 },
            marks: { kind: "characters", ramp: "=+x=+:·   ", ...face },
            palette: [glow],
            size: 6.4,
            pitch: [6.8, 7.8],
            contrast: 0.6,
          }),
          Running(h, brand, { ...put(SIDE, 62, INNER), ...MONO, color: "ink" }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand, {}, MONO)),
      Foot(h, brand, MONO, { background: "ink", height: 1.4 }),
    ],
  };
};
