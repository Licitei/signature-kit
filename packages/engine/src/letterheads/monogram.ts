import type { Style } from "../compose.js";
import { initials } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  at,
  BLACK,
  brief,
  Caption,
  EDGE,
  Foot,
  FULL,
  INNER,
  Meta,
  Mosaic,
  Plate,
  put,
  SIDE,
  upper,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const monogram = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const [head = "", ...tail] = brief(brand.name).split(" ");
  const rest = tail.join(" ");
  const tall = 318;
  const heavy = {
    family: "Geist",
    fontWeight: 700,
    fontSize: 92,
    lineHeight: 0.98,
    letterSpacing: -3,
    color: BLACK,
    fitSingleLine: true,
    fitMinScale: 0.3,
  } satisfies Style;
  const dots = (box: Style, text: string) =>
    Mosaic(h, box, {
      source: { kind: "text", text, family: "Geist", fontWeight: 700, align: "center" },
      marks: { kind: "characters", ramp: "&&&&&&%+::.", family: "Plex Mono", fontWeight: 700 },
      palette: ["#8a8a8a", "#8a8a8a", "#a4a4a4", "#b9b9b9"],
      size: 5.6,
      pitch: [3.36, 5.9],
    });
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [EDGE + tall + 44, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          dots(at(EDGE, EDGE, FULL, tall), initials(brand.name)),
          h.text.style({ ...put(EDGE + 8, EDGE - 6, FULL - 16), ...heavy }).children(head),
          rest === ""
            ? undefined
            : h.view
                .style({ ...at(EDGE + 8, EDGE + tall - 96, FULL - 16, 104), justify: "end" })
                .children(h.text.style({ ...heavy, textAlign: "right" }).children(rest)),
          Caption(h, {
            ...put(SIDE, EDGE + tall + 16, INNER - (brand.logo === undefined ? 0 : 130)),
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
          Plate(h, brand, WIDE - SIDE - 110, EDGE + tall + 12, 110, 18),
        ),
      ),
      h.background(
        h.layer(
          dots(at(EDGE, EDGE, FULL, 41.3), initials(brand.name)),
          h.text
            .style({ ...put(SIDE, 60, INNER), ...heavy, fontSize: 13, letterSpacing: -0.4 })
            .children(brand.name),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(Meta(h, brand)),
      Foot(h, brand, {}, { background: BLACK, height: 1.6 }),
    ],
  };
};
