import { Match, Schema } from "effect";
import type { Brand } from "../letterheads.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";
import { bitmap } from "./bitmap.js";
import { blocks } from "./blocks.js";
import { blueprint } from "./blueprint.js";
import { chapada } from "./chapada.js";
import { command } from "./command.js";
import { datasheet } from "./datasheet.js";
import { editorial } from "./editorial.js";
import { emblem } from "./emblem.js";
import { figure } from "./figure.js";
import { glyphband } from "./glyphband.js";
import { horizon } from "./horizon.js";
import { nocturne } from "./nocturne.js";
import { riso } from "./riso.js";
import { scanline } from "./scanline.js";
import { topography } from "./topography.js";
import { tractor } from "./tractor.js";
import { window } from "./window.js";

export const ArtDesign = Schema.Literals([
  "chapada",
  "nocturne",
  "riso",
  "bitmap",
  "editorial",
  "emblem",
  "glyphband",
  "command",
  "datasheet",
  "scanline",
  "figure",
  "window",
  "tractor",
  "blocks",
  "horizon",
  "topography",
  "blueprint",
]);
export type ArtDesign = typeof ArtDesign.Type;

export const PhotoDesign = Schema.Literals(["chapada", "riso", "bitmap", "editorial", "emblem"]);
export type PhotoDesign = typeof PhotoDesign.Type;

export const artFrame = <M>(h: H<M>, design: ArtDesign, brand: Brand, artwork: Artwork): Frame<M> =>
  Match.value(design).pipe(
    Match.when("chapada", () => chapada(h, brand, artwork)),
    Match.when("nocturne", () => nocturne(h, brand)),
    Match.when("riso", () => riso(h, brand, artwork)),
    Match.when("bitmap", () => bitmap(h, brand, artwork)),
    Match.when("editorial", () => editorial(h, brand, artwork)),
    Match.when("emblem", () => emblem(h, brand, artwork)),
    Match.when("glyphband", () => glyphband(h, brand)),
    Match.when("command", () => command(h, brand)),
    Match.when("datasheet", () => datasheet(h, brand)),
    Match.when("scanline", () => scanline(h, brand)),
    Match.when("figure", () => figure(h, brand)),
    Match.when("window", () => window(h, brand)),
    Match.when("tractor", () => tractor(h, brand)),
    Match.when("blocks", () => blocks(h, brand)),
    Match.when("horizon", () => horizon(h, brand)),
    Match.when("topography", () => topography(h, brand)),
    Match.when("blueprint", () => blueprint(h, brand)),
    Match.exhaustive,
  );
