import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import type { ContentNode } from "./content";
import { renderContent } from "./render-content";

export const contentBody = (nodes: ReadonlyArray<ContentNode>) =>
  Html.component({
    name: "ContentBody",
    props: Schema.Struct({ skipLeadingHeading: Schema.Boolean }),
    model: Schema.Struct({}),
    message: Schema.Never,
  }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) =>
      h.div
        .attr("style", "display: contents")
        .children(
          ...renderContent(
            nodes.filter(
              (node, index) =>
                !(h.props.skipLeadingHeading && index === 0 && node.type === "heading"),
            ),
            h,
          ),
        ),
  });
