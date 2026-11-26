import { Route } from "@effect/ui";
import { Schema } from "effect";

export const Locale = Schema.Literals(["en-US", "pt-BR"]);
export type Locale = typeof Locale.Type;

export const SearchQuery = Schema.String.check(Schema.isMaxLength(200));
export type SearchQuery = typeof SearchQuery.Type;

export const AppRoute = Route.union({
  Home: Route.make("/:locale", {
    params: { locale: Locale },
  }),
  Search: Route.make("/:locale/search", {
    params: { locale: Locale },
    search: { q: Schema.optional(Schema.String) },
  }),
  Docs: Route.make("/:locale/docs/*", {
    params: { locale: Locale, "*": Schema.String },
  }),
  Blog: Route.make("/:locale/blog", {
    params: { locale: Locale },
  }),
  BlogTags: Route.make("/:locale/blog/tags", {
    params: { locale: Locale },
  }),
  BlogTag: Route.make("/:locale/blog/tags/:slug", {
    params: { locale: Locale, slug: Schema.String },
  }),
  BlogArticle: Route.make("/:locale/blog/:slug", {
    params: { locale: Locale, slug: Schema.String },
  }),
  Changelog: Route.make("/:locale/changelog", {
    params: { locale: Locale },
  }),
  ChangelogEntry: Route.make("/:locale/changelog/:slug", {
    params: { locale: Locale, slug: Schema.String },
  }),
  NotFound: Route.make("/*"),
});

export type AppRoute = typeof AppRoute.Type;

export const homePath = (locale: Locale) => AppRoute.print(AppRoute.Home({ params: { locale } }));

export const pagePath = (locale: Locale, path: string) => `/${locale}/${path}`;
