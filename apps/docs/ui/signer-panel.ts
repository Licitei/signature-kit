import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { signingView } from "./signing-view";

export const SignerPreset = Schema.Literals(["rapida", "lote", "rubrica"]);
export type SignerPreset = typeof SignerPreset.Type;

export const SignerPanel = Html.component({
  name: "SignerPanel",
  props: Schema.Struct({ preset: SignerPreset }),
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h.div
      .attr("style", "display: contents")
      .children(signingView(h, h.props.preset === "rapida" ? undefined : h.props.preset)),
});
