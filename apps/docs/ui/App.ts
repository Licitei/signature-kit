import { Head, Router, UiSchema } from "@effect/ui";
import { Html, HtmlHead } from "@effect/ui/html";
import { Schema } from "effect";
import en from "../messages/en-US.json";
import pt from "../messages/pt-BR.json";
import { AppRoute, type Locale } from "./routes";

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ToggledTheme: {},
});

export type AppMessage = typeof AppMessage.Type;

const copy = (locale: Locale) => (locale === "pt-BR" ? pt : en);

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({
    route: AppRoute,
    theme: Schema.Literals(["light", "dark"]),
  }),
  message: AppMessage,
}).make({
  init: ($) => ({ route: $.props.route, theme: "light" }),
  update: {
    ChangedRoute: ($, { route }) => $.evolve({ route }),
    ToggledTheme: ($) => $.evolve({ theme: (theme) => (theme === "light" ? "dark" : "light") }),
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
  ],
  head: ($) => [
    Head.titleTemplate((title) =>
      title === "" ? "SignatureKit — Effect-native digital signatures for TypeScript" : title,
    ),
    HtmlHead.lang($.model.route.params.locale),
    Head.title("SignatureKit — Effect-native digital signatures for TypeScript"),
  ],
  view: (h, model) => {
    const locale = model.route.params.locale;
    const text = copy(locale);
    const home = AppRoute.Home({ params: { locale } });
    return h.div.children(
      h.header.children(
        h.a.attr("href", AppRoute.print(home)).children("SignatureKit"),
        h.nav.children(
          h.a
            .attr("href", AppRoute.print(AppRoute.Docs({ params: { locale, "*": "" } })))
            .children(text.nav_docs),
          h.a
            .attr("href", AppRoute.print(AppRoute.Blog({ params: { locale } })))
            .children("Blog"),
          h.a
            .attr("href", AppRoute.print(AppRoute.Changelog({ params: { locale } })))
            .children("Changelog"),
        ),
        h.button
          .on("click", AppMessage.ToggledTheme())
          .attr("aria-label", locale === "pt-BR" ? "Alternar tema" : "Toggle theme")
          .children(model.theme === "light" ? "☾" : "☀"),
      ),
      h.main.children(
        AppRoute.match(model.route, {
          Home: () => h.h1.children(text.hero_title ?? "SignatureKit"),
          Search: () => h.h1.children("Search"),
          Docs: (route) => h.h1.children(`Docs: ${route.params["*"]}`),
          Blog: () => h.h1.children("Blog"),
          BlogTags: () => h.h1.children("Tags"),
          BlogTag: (route) => h.h1.children(`Tag: ${route.params.slug}`),
          BlogArticle: (route) => h.h1.children(`Article: ${route.params.slug}`),
          Changelog: () => h.h1.children("Changelog"),
          ChangelogEntry: (route) => h.h1.children(`Changelog: ${route.params.slug}`),
          NotFound: () => h.h1.children("Not found"),
        }),
      ),
      h.footer.children(
        h.p.children(text.footer_copyright),
      ),
    );
  },
});
