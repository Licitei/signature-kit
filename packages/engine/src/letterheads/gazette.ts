import type { Style } from "../compose.js";
import { mixColor } from "../letterheads.js";
import type { Brand } from "../letterheads.js";
import {
  Art,
  at,
  Bar,
  BLACK,
  Caption,
  Contacts,
  halves,
  headline,
  inks,
  LegalName,
  Logo,
  MONO,
  NarrowFoot,
  photoSource,
  Poster,
  put,
  Running,
  SIDE,
  upper,
  WHITE,
  WIDE,
} from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const gazette = <M>(h: H<M>, brand: Brand, artwork: Artwork): Frame<M> => {
  const ink = inks(brand);
  const serif = { family: "Plex Serif" } satisfies Style;
  const left = 40;
  const wide = WIDE - left * 2;
  const print = (box: Style, color: string, seed: number) =>
    Art(h, box, {
      source:
        artwork.photo === undefined
          ? { kind: "noise", seed, scale: 190, octaves: 5, bands: 7 }
          : photoSource(artwork.photo),
      palette: [
        mixColor(color, BLACK, 0.5),
        mixColor(color, WHITE, 0.3),
        mixColor(color, WHITE, 0.86),
      ],
      method: "bayer4",
      cell: 1.25,
      contrast: artwork.photo === undefined ? 1.1 : 0.2,
      brightness: artwork.photo === undefined ? 0 : 0.06,
      gamma: artwork.photo === undefined ? 1 : 0.72,
    });
  const rule = (y: number, height: number) =>
    Bar(h, { ...at(left, y, wide, height), background: "ink" });
  const top = 206;
  const tall = 176;
  const main = 344;
  const small = wide - main - 8;
  const shown = headline(brand.name);
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [top + tall + 36, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          rule(32, 3),
          rule(37, 0.6),
          h.row
            .style({ ...put(left, 42.5, wide), gap: 10, align: "center" })
            .children(
              h.view
                .style({ width: 150, shrink: 0 })
                .children(
                  Caption(h, { color: "ink", fontWeight: 700 }).children(
                    brand.cnpj === undefined ? "DOCUMENTO OFICIAL" : `CNPJ ${brand.cnpj}`,
                  ),
                ),
              h.view
                .style({ width: wide - 160, shrink: 0 })
                .children(
                  Contacts(
                    h,
                    brand,
                    { ...MONO, fontSize: 7, color: "ink", textAlign: "right" },
                    "  ·  ",
                  ),
                ),
            ),
          rule(57, 0.6),
          h.view.style({ ...at(left, 60, wide, 136), justify: "center", gap: 7 }).children(
            Poster(h, halves(shown), wide, 64, {
              ...serif,
              fontWeight: 600,
              textAlign: "center",
              letterSpacing: -1.2,
              lineHeight: 1.02,
            }),
            shown === brand.name
              ? h.text
                  .style({
                    ...serif,
                    fontSize: 7.4,
                    letterSpacing: 2.4,
                    fontWeight: 600,
                    color: "ink",
                    textAlign: "center",
                    fitSingleLine: true,
                    fitMinScale: 0.5,
                  })
                  .children(upper(brand.tagline ?? "Papel timbrado"))
              : LegalName(h, brand, shown, {
                  ...serif,
                  fontSize: 10,
                  fontWeight: 600,
                  textAlign: "center",
                  padding: [0, 40, 0, 40],
                }),
          ),
          rule(198, 0.6),
          rule(200.4, 2),
          print(at(left, top, main, tall), ink.primary, 42),
          print(at(left + main + 8, top, small, (tall - 8) / 2), ink.second, 7),
          print(at(left + main + 8, top + (tall + 8) / 2, small, (tall - 8) / 2), "#6b6b6b", 19),
          brand.logo === undefined
            ? undefined
            : h.view
                .style({
                  ...at(left + 10, top + tall - 50, 128, 40),
                  background: WHITE,
                  padding: 6,
                  justify: "center",
                  align: "center",
                })
                .children(Logo(h, brand.logo, 116, 28)),
          h.row
            .style({ ...put(left, top + tall + 6, wide), gap: 10 })
            .children(
              h.view
                .style({ width: wide, shrink: 0 })
                .children(
                  Caption(h, { fitSingleLine: true, fitMinScale: 0.5 }).children(
                    [shown === brand.name ? undefined : brand.tagline, brand.address]
                      .filter((part) => part !== undefined)
                      .join("  ·  "),
                  ),
                ),
            ),
        ),
      ),
      h.background(
        h.layer(
          rule(32, 3),
          print(at(left, 38, wide, 9), ink.primary, 42),
          Running(
            h,
            { ...brand, name: shown },
            {
              ...put(left, 54, wide),
              ...serif,
              color: "ink",
              letterSpacing: 2.2,
              textAlign: "center",
            },
          ),
          rule(68, 0.6),
        ),
      ),
      NarrowFoot(h, brand, serif, { background: "ink" }),
    ],
  };
};
