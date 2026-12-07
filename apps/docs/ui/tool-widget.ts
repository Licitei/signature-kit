import { Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import {
  initialToolWidget,
  ToolsMount,
  toolView,
  ToolWidgetId,
  ToolWidgetState,
} from "./tool-view";

const ToolWidgetMessage = UiSchema.TaggedEnum({ Changed: { state: ToolWidgetState } });

export const ToolWidget = Html.component({
  name: "ToolWidget",
  props: Schema.Struct({ tool: ToolWidgetId }),
  model: ToolWidgetState,
  message: ToolWidgetMessage,
}).make({
  init: () => initialToolWidget,
  update: { Changed: ($, { state }) => $.set(state) },
  view: (h, model) =>
    h.div
      .attr("style", "display: contents")
      .children(
        toolView(
          h,
          model,
          h.props.tool,
          h.div.onMount(
            ToolsMount({ tool: h.props.tool }).pipe(
              Mount.map((state) => ToolWidgetMessage.Changed({ state })),
            ),
          ),
        ),
      ),
});
