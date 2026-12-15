import type { RubricStrip } from "../pdf-stamps.js";
import { ArtDesign, PhotoDesign } from "../letterheads.js";
export { ArtDesign, PhotoDesign };
import type { Brand, CustomImageLetterhead } from "../letterheads.js";
import { WIDE, TALL, Footer } from "../pdf-letterhead-parts.js";
import type { Artwork, ArtZone, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";
import type { View } from "effect/ui";
import { ascii, asciiZone } from "./ascii.js";
import { bitmap, bitmapZone } from "./bitmap.js";
import { chapada, chapadaZone } from "./chapada.js";
import { horizon, horizonZone } from "./horizon.js";
import { riso, risoZone } from "./riso.js";
import { scanline, scanlineZone } from "./scanline.js";
import { stipple, stippleZone } from "./stipple.js";

const frames: {
  readonly [Design in ArtDesign]: <M>(h: H<M>, brand: Brand, artwork: Artwork) => Frame<M>;
} = {
  chapada,
  horizon,
  scanline,
  stipple,
  bitmap,
  riso,
  ascii,
};

export const artFrame = <M>(h: H<M>, design: ArtDesign, brand: Brand, artwork: Artwork): Frame<M> =>
  frames[design](h, brand, artwork);

const zones: { readonly [Design in ArtDesign]: (brand: Brand) => ArtZone } = {
  chapada: chapadaZone,
  horizon: horizonZone,
  scanline: scanlineZone,
  stipple: stippleZone,
  bitmap: bitmapZone,
  riso: risoZone,
  ascii: asciiZone,
};

export const artZone = (design: ArtDesign, brand: Brand): ArtZone => zones[design](brand);

export const customImageFrame = <M>(
  h: H<M>,
  { image, safeMargins, brand }: CustomImageLetterhead,
  strip: ReturnType<typeof RubricStrip<M>> | undefined,
  replacement: View.Input<M, never> | false | undefined,
): Frame<M> => ({
  margins: safeMargins ?? [52, 52, 52, 52],
  bands: [
    h.background.children(h.image.src(image).fit("cover").style({ width: WIDE, height: TALL })),
    h.footer.children(
      replacement === undefined
        ? brand === undefined
          ? undefined
          : Footer(h, brand)
        : replacement === false
          ? undefined
          : replacement,
      strip,
    ),
  ],
});
