import { Head, Router, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { installFeedbackSelection } from "./feedback";
import { AppRoute } from "./routes";

export const OverlayKind = Schema.Literals(["menu", "search"]);
export type OverlayKind = typeof OverlayKind.Type;

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ToggledTheme: {},
});
export type AppMessage = typeof AppMessage.Type;

const Model = Schema.Struct({
  route: AppRoute,
  theme: Schema.Literals(["light", "dark"]),
});

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Model,
  message: AppMessage,
}).make({
  init: ($) => ({
    route: $.props.route,
    theme: "light",
  }),
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route }),
    ToggledTheme: ($) =>
      $.evolve({ theme: (theme) => (theme === "light" ? "dark" : "light") }),
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
  ],
  head: () => [Head.title("SignatureKit")],
  view: (h, model) =>
    h.div.children(
      h.h1.children("SignatureKit"),
      h.p.children(`Route: ${model.route._tag}`),
    ),
});

export const feedbackSelectionInit = () => installFeedbackSelection(document);
