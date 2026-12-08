import { Schema } from "effect";
import type { Brand } from "../letterheads.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";
import { bitmap } from "./bitmap.js";
import { chapada } from "./chapada.js";
import { horizon } from "./horizon.js";
import { riso } from "./riso.js";
import { scanline } from "./scanline.js";
import { stipple } from "./stipple.js";

export const ArtDesign = Schema.Literals([
  "chapada",
  "horizon",
  "scanline",
  "stipple",
  "bitmap",
  "riso",
]);
export type ArtDesign = typeof ArtDesign.Type;

export const PhotoDesign = Schema.Literals(["chapada", "bitmap"]);
export type PhotoDesign = typeof PhotoDesign.Type;

const frames: {
  readonly [Design in ArtDesign]: <M>(h: H<M>, brand: Brand, artwork: Artwork) => Frame<M>;
} = {
  chapada,
  horizon,
  scanline,
  stipple,
  bitmap,
  riso,
};

export const artFrame = <M>(h: H<M>, design: ArtDesign, brand: Brand, artwork: Artwork): Frame<M> =>
  frames[design](h, brand, artwork);
