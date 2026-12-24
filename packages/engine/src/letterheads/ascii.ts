import type { GlyphArt, Style } from "../compose.js";
import { RegistrationMarks } from "../composition/patterns.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  brief,
  Imprint,
  inks,
  INNER,
  Running,
  sheet,
  SIDE,
  Tagline,
  upper,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, ArtZone, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

const TOP = 118;
const FOOT = 78;
const RAMP = " .:-=+*#%@";
const INVERSE = "@%#*+=-:. ";
const MARK = 9;

const rise = (text: string) => Math.min(92, INNER / (text.length * 0.74));

export const asciiZone = (brand: Brand): ArtZone => ({
  hero: TOP + rise(upper(brief(brand))) + 62,
  foot: FOOT + 60,
});

export const ascii = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const page = sheet(artwork.inset);
  const shown = brief(brand);
  const word = upper(shown);
  const height = rise(word);
  const { hero, foot } = asciiZone(brand);
  const type = (box: Style, art: Partial<GlyphArt> & Pick<GlyphArt, "source">) =>
    h.glyphs.style(box).art({
      marks: { kind: "characters", ramp: RAMP, family: "Plex Mono", fontWeight: 500 },
      palette: [ink.primary],
      size: 5.4,
      ...art,
    });
  const field = (top: number, depth: number, rising: boolean, size: number, span = 1) =>
    type(at(page.edge, top, page.wide * span, depth), {
      source: rising
        ? { kind: "linear", angle: 270 }
        : { kind: "radial", center: [0, 1], radius: 1.2 },
      marks: {
        kind: "characters",
        ramp: rising ? RAMP : INVERSE,
        family: "Plex Mono",
        fontWeight: 500,
      },
      palette: [ink.soft, ink.primary],
      size,
      gamma: 0.72,
    });
  const marks = (points: ReadonlyArray<readonly [number, number]>) =>
    RegistrationMarks({ points, size: MARK, color: ink.deep, strokeWidth: 0.45 });
  const ground = [
    field(page.footTop(FOOT), FOOT + 3, false, 5.6, 0.56),
    Imprint(h, brand, at(SIDE, page.textTop(foot), INNER)),
  ];
  const frame = [
    [SIDE - MARK, TOP - MARK],
    [WIDE - SIDE + MARK, TOP - MARK],
    [SIDE - MARK, TOP + height + MARK],
    [WIDE - SIDE + MARK, TOP + height + MARK],
  ] satisfies ReadonlyArray<readonly [number, number]>;
  return {
    margins: [86, SIDE, page.footMargin(foot), SIDE],
    firstMargins: [hero, SIDE, page.footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          ...(page.edge < TOP - 34 ? [field(page.edge, TOP - 34 - page.edge, true, 4.6)] : []),
          h.drawing.style(at(0, 0, WIDE, hero)).shapes([marks(frame)]),
          type(at(SIDE, TOP, INNER, height), {
            source: { kind: "text", text: word, family: "Geist", fontWeight: 700, align: "left" },
            marks: { kind: "characters", ramp: INVERSE, family: "Plex Mono", fontWeight: 500 },
            palette: [ink.night],
            size: Math.max(3.2, height / 15),
            threshold: 0.42,
          }),
          Tagline(h, brand, {
            ...at(SIDE, TOP + height + 22, INNER),
            family: "Plex Mono",
            fontSize: 9.5,
            letterSpacing: 0.4,
          }),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          ...(page.edge < 26 ? [field(page.edge, 26 - page.edge, true, 3.8)] : []),
          Running(
            h,
            { ...brand, name: shown },
            { ...at(SIDE, 41, INNER - 80), color: ink.night, fontWeight: 700, family: "Plex Mono" },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
