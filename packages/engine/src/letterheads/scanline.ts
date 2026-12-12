import type { DitherArt, Style } from "../compose.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  brief,
  Imprint,
  inks,
  INNER,
  put,
  Running,
  sheet,
  SIDE,
  Tagline,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, ArtZone, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

const DOME = 92;
const TOP = 132;

const wordmark = (brand: Brand) => {
  const [head = "", ...tail] = upper(brief(brand.name)).split(" ");
  return tail.length === 0 ? [head] : [head, tail.join(" ")];
};
const rise = (text: string) => Math.min(128, INNER / (text.length * 0.93));

export const scanlineZone = (brand: Brand): ArtZone => {
  const lines = wordmark(brand);
  const second = lines[1] === undefined ? 0 : rise(lines[1]) + 14;
  return { hero: TOP + rise(lines[0] ?? "") + second + 58, foot: DOME + 44 };
};

export const scanline = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const page = sheet(artwork.inset);
  const shown = brief(brand.name);
  const lines = wordmark(brand);
  const scan = (box: Style, art: Partial<DitherArt> & Pick<DitherArt, "source">) =>
    Art(h, box, {
      palette: [ink.primary, WHITE],
      method: "halftoneLines",
      cell: 1.1,
      period: 4,
      angle: 90,
      knockout: true,
      ...art,
    });
  const word = (text: string, y: number, height: number) =>
    scan(at(SIDE, y, INNER, height), {
      source: { kind: "text", text, family: "Geist", fontWeight: 700, align: "left" },
      brightness: 0.32,
    });
  const sun = (x: number, radius: number, shown_: number, top: number, color: string) =>
    scan(at(x - radius, top, radius * 2, shown_), {
      source: { kind: "linear", angle: top < 100 ? 90 : 270 },
      palette: [color, WHITE],
      gamma: 0.62,
      fade: {
        center: [0.5, top < 100 ? 1 - radius / shown_ : radius / shown_],
        radius: [0.5, radius / shown_],
        from: 0.985,
        to: 1,
      },
    });
  const first = rise(lines[0] ?? "");
  const second = lines[1] === undefined ? 0 : rise(lines[1]) + 14;
  const top = TOP;
  const dome = DOME;
  const { hero, foot } = scanlineZone(brand);
  const ground = [
    sun(WIDE / 2, 168, dome, page.footTop(dome), ink.primary),
    Imprint(h, brand, put(SIDE, page.textTop(foot), INNER)),
  ];
  return {
    margins: [86, SIDE, page.footMargin(foot), SIDE],
    firstMargins: [hero, SIDE, page.footMargin(foot), SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          sun(WIDE - SIDE - 60, 96, 84, page.edge, ink.second),
          word(lines[0] ?? "", top, first),
          lines[1] === undefined ? undefined : word(lines[1], top + first + 14, second - 14),
          Tagline(h, brand, { ...put(SIDE, top + first + second + 14, INNER), fontSize: 10.5 }),
          ...ground,
        ),
      ),
      h.background(
        h.layer(
          sun(WIDE - SIDE - 24, 34, 26, page.edge, ink.second),
          Running(
            h,
            { ...brand, name: shown },
            { ...put(SIDE, 41, INNER - 80), color: ink.primary, fontWeight: 700 },
          ),
          ...ground,
        ),
      ),
    ],
  };
};
