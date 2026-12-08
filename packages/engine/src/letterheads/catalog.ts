import { Schema } from "effect";
import type { Brand } from "../letterheads.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";
import { bitmap } from "./bitmap.js";
import { blocks } from "./blocks.js";
import { charfield } from "./charfield.js";
import { chapada } from "./chapada.js";
import { gazette } from "./gazette.js";
import { horizon } from "./horizon.js";
import { monogram } from "./monogram.js";
import { riso } from "./riso.js";
import { scanline } from "./scanline.js";
import { stipple } from "./stipple.js";
import { window } from "./window.js";

export const ArtDesign = Schema.Literals([
  "chapada",
  "horizon",
  "blocks",
  "monogram",
  "scanline",
  "stipple",
  "charfield",
  "bitmap",
  "riso",
  "gazette",
  "window",
]);
export type ArtDesign = typeof ArtDesign.Type;

export const PhotoDesign = Schema.Literals(["chapada", "bitmap", "gazette"]);
export type PhotoDesign = typeof PhotoDesign.Type;

const frames: {
  readonly [Design in ArtDesign]: <M>(h: H<M>, brand: Brand, artwork: Artwork) => Frame<M>;
} = {
  chapada,
  horizon,
  blocks,
  monogram,
  scanline,
  stipple,
  charfield,
  bitmap,
  riso,
  gazette,
  window,
};

export const artFrame = <M>(h: H<M>, design: ArtDesign, brand: Brand, artwork: Artwork): Frame<M> =>
  frames[design](h, brand, artwork);
