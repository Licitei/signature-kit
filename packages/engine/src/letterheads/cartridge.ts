import type { Brand } from "../letterheads.js";
import { SIDE } from "../pdf-letterhead-parts.js";
import type { Artwork, Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const cartridge = <M>(_h: H<M>, _brand: Brand, _artwork: Artwork): Frame<M> => ({
  margins: [84, SIDE, 34, SIDE],
  bands: [],
});
