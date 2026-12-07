import { Schema } from "effect";
import type { Brand } from "../letterheads.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";
import { bitmap } from "./bitmap.js";
import { blocks } from "./blocks.js";
import { blueprint } from "./blueprint.js";
import { cartridge } from "./cartridge.js";
import { chapada } from "./chapada.js";
import { charfield } from "./charfield.js";
import { command } from "./command.js";
import { datasheet } from "./datasheet.js";
import { dotseal } from "./dotseal.js";
import { editorial } from "./editorial.js";
import { emblem } from "./emblem.js";
import { figure } from "./figure.js";
import { glyphband } from "./glyphband.js";
import { hatchrule } from "./hatchrule.js";
import { horizon } from "./horizon.js";
import { lettering } from "./lettering.js";
import { monogram } from "./monogram.js";
import { nocturne } from "./nocturne.js";
import { outline } from "./outline.js";
import { riso } from "./riso.js";
import { scanline } from "./scanline.js";
import { stamp } from "./stamp.js";
import { stipple } from "./stipple.js";
import { terminal } from "./terminal.js";
import { topography } from "./topography.js";
import { tractor } from "./tractor.js";
import { window } from "./window.js";

export const ArtDesign = Schema.Literals([
  "chapada",
  "charfield",
  "glyphband",
  "command",
  "emblem",
  "lettering",
  "outline",
  "terminal",
  "datasheet",
  "monogram",
  "bitmap",
  "editorial",
  "horizon",
  "blocks",
  "riso",
  "scanline",
  "dotseal",
  "figure",
  "hatchrule",
  "cartridge",
  "window",
  "stamp",
  "stipple",
  "nocturne",
  "blueprint",
  "tractor",
  "topography",
]);
export type ArtDesign = typeof ArtDesign.Type;

export const PhotoDesign = Schema.Literals([
  "chapada",
  "emblem",
  "bitmap",
  "editorial",
  "riso",
  "cartridge",
]);
export type PhotoDesign = typeof PhotoDesign.Type;

const frames: {
  readonly [Design in ArtDesign]: <M>(h: H<M>, brand: Brand, artwork: Artwork) => Frame<M>;
} = {
  chapada,
  charfield,
  glyphband,
  command,
  emblem,
  lettering,
  outline,
  terminal,
  datasheet,
  monogram,
  bitmap,
  editorial,
  horizon,
  blocks,
  riso,
  scanline,
  dotseal,
  figure,
  hatchrule,
  cartridge,
  window,
  stamp,
  stipple,
  nocturne,
  blueprint,
  tractor,
  topography,
};

export const artFrame = <M>(h: H<M>, design: ArtDesign, brand: Brand, artwork: Artwork): Frame<M> =>
  frames[design](h, brand, artwork);
