import type { GlyphArt } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Address,
  Art,
  at,
  Bar,
  BLACK,
  brief,
  Caption,
  EDGE,
  Foot,
  FULL,
  halves,
  INNER,
  MONO,
  Mosaic,
  OutlinedPixels,
  Plate,
  put,
  SIDE,
  Tagline,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const outline = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const words = halves(upper(brief(brand.name)));
  const word = (text: string): GlyphArt["source"] => ({
    kind: "text",
    text,
    family: "Geist",
    fontWeight: 700,
  });
  const pitch = 3.5;
  const tall = words.length === 1 ? 117 : 81;
  const top = 112;
  const end = top + words.length * (tall + 12);
  const grey = mixColor(BLACK, WHITE, 0.62);
  const panel = 104;
  const long = brand.name.length > 52;
  const wordmark = words.flatMap((text, index) => [
    ...OutlinedPixels(
      h,
      [SIDE, top + index * (tall + 12)],
      [INNER, tall],
      word(text),
      pitch,
      BLACK,
    ),
    Art(h, at(SIDE, top + index * (tall + 12), INNER, tall), {
      source: { kind: "text", text, family: "Geist", fontWeight: 700 },
      palette: [grey, WHITE],
      method: "halftoneLines",
      cell: 0.75,
      period: 4,
      angle: 45,
      brightness: 0.72,
      knockout: true,
    }),
  ]);
  const item = (index: number, text: string | undefined) =>
    text === undefined
      ? undefined
      : h.text
          .style({ ...MONO, fontSize: 7.6, color: "ink", lineHeight: 1.5 })
          .children(`[${index}] ${text}`);
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [end + panel + 30, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          Mosaic(h, at(SIDE, 42, 97.2, 45), {
            source: { kind: "linear", angle: 0 },
            marks: { kind: "characters", ramp: "█▓▒░", family: "Plex Mono", fontWeight: 700 },
            palette: [BLACK],
            size: 9,
            pitch: [5.4, 9],
          }),
          h.view
            .style(put(SIDE + 114, 41, 200))
            .children(
              item(1, brand.cnpj === undefined ? undefined : `CNPJ ${brand.cnpj}`),
              item(2, brand.contact?.phone),
              item(3, brand.contact?.email),
              item(4, brand.contact?.site),
            ),
          Plate(h, brand, WIDE - SIDE - 140, 44, 140, 44),
          ...wordmark,
          Bar(h, { ...at(EDGE, end + 4, FULL, panel), background: BLACK }),
          Mosaic(h, at(EDGE, end + 4 + panel - 42, FULL, 42), {
            source: { kind: "linear", angle: 270 },
            marks: { kind: "dots" },
            palette: [WHITE],
            size: 2.6,
            pitch: [4.2, 4.2],
            dither: true,
            contrast: 0.2,
            brightness: 0.25,
          }),
          Caption(h, { ...put(SIDE, end + 14, INNER), color: grey, letterSpacing: 1.2 }).children(
            "RAZÃO SOCIAL",
          ),
          h.text
            .style({
              ...put(SIDE, end + 25, INNER),
              ...MONO,
              fontWeight: 700,
              color: WHITE,
              lineHeight: 1.2,
              ...(long
                ? { fontSize: 9.2 }
                : { fontSize: 15, fitSingleLine: true, fitMinScale: 0.5 }),
            })
            .children(brand.name),
          Tagline(h, brand, {
            ...put(SIDE, end + (long ? 52 : 46), INNER),
            ...MONO,
            fontSize: 8,
            color: WHITE,
          }),
        ),
      ),
      h.background(
        h.layer(
          ...OutlinedPixels(h, [SIDE, 36], [240, 24], word(upper(brief(brand.name))), 1.5, BLACK),
          Caption(h, {
            ...put(SIDE + 250, 46, INNER - 250),
            textAlign: "right",
            color: "ink",
          }).children("[", h.pageNumber, "] de ", h.totalPages),
          Bar(h, { ...at(SIDE, 66, INNER, 1), background: BLACK }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 20, 0] }).children(Address(h, brand, MONO)),
      Foot(h, brand, MONO, { background: BLACK, height: 1 }),
    ],
  };
};
