import type { Brand } from "../letterheads.js";
import { SIDE } from "../pdf-letterhead-parts.js";
import type { Frame } from "../pdf-letterhead-parts.js";
import type { H } from "../pdf-ui.js";

export const hatchrule = <M>(_h: H<M>, _brand: Brand): Frame<M> => ({
  margins: [84, SIDE, 34, SIDE],
  bands: [],
});
