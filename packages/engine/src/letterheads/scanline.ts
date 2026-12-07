import type { Brand } from "../letterheads.js";
import { Art, at, Bar, brief, EDGE, Foot, FULL, inks, INNER, LabelTag, MONO, Plate, put, Running, SIDE, upper, WHITE, WIDE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const scanline = <M>(h: H<M>, brand: Brand): Frame<M> => {
  const ink = inks(brand);
  const rule = (height: number) =>
    Art(h, at(EDGE, EDGE, FULL, height), {
      source: { kind: "linear", angle: 0 },
      palette: [ink.primary, WHITE],
      method: "bayer4",
      cell: 1.42,
      knockout: true,
    });
  const tag = (label: string, value: string | undefined) => LabelTag(h, label, value, ink.primary);
  return {
    margins: [84, SIDE, 34, SIDE],
    firstMargins: [178, SIDE, 34, SIDE],
    bands: [
      h.firstBackground(
        h.layer(
          rule(8.52),
          Art(h, at(SIDE, 44, INNER - (brand.logo === undefined ? 0 : 150), 84), {
            source: {
              kind: "text",
              text: upper(brief(brand.name)),
              family: "Geist",
              fontWeight: 700,
            },
            palette: [ink.primary, WHITE],
            method: "halftoneLines",
            cell: 1.2,
            period: 2,
            angle: 90,
            brightness: 0.5,
            knockout: true,
          }),
          Plate(h, brand, WIDE - SIDE - 130, 60, 130, 44),
          h.text
            .style({
              ...put(SIDE, 140, INNER),
              ...MONO,
              fontSize: 9,
              fontWeight: 700,
              color: "ink",
              fitSingleLine: true,
              fitMinScale: 0.5,
            })
            .children(upper(brand.name)),
          Bar(h, { ...at(SIDE, 158, INNER, 1), background: ink.primary }),
        ),
      ),
      h.background(
        h.layer(
          rule(5.68),
          Running(h, brand, { ...put(SIDE, 46, INNER), ...MONO, color: "ink" }),
          Bar(h, { ...at(SIDE, 62, INNER, 1), background: ink.primary }),
        ),
      ),
      h.firstHeader.style({ margin: [0, 0, 22, 0] }).children(
        h.row.style({ gap: 18 }).children(
          h.view
            .style({ basis: 1, grow: 1, gap: 4 })
            .children(tag("CNPJ", brand.cnpj), tag("SEDE", brand.address)),
          h.view
            .style({ basis: 1, grow: 1, gap: 4 })
            .children(
              tag("MAIL", brand.contact?.email),
              tag("FONE", brand.contact?.phone),
              tag("SITE", brand.contact?.site),
            ),
        ),
      ),
      Foot(h, brand, MONO, { background: ink.primary, height: 1 }),
    ],
  };
};
