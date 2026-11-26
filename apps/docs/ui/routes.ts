import { Route } from "@effect/ui";
import { Schema } from "effect";

export const AppRoute = Route.union({
  Home: Route.make("/"),
  Docs: Route.make("/docs"),
  DocsPage: Route.make("/docs/*"),
  Blog: Route.make("/blog"),
  BlogTags: Route.make("/blog/tags"),
  BlogTag: Route.make("/blog/tags/:slug", {
    params: { slug: Schema.String },
  }),
  BlogArticle: Route.make("/blog/:slug", {
    params: { slug: Schema.String },
  }),
  Changelog: Route.make("/changelog"),
  ChangelogEntry: Route.make("/changelog/:slug", {
    params: { slug: Schema.String },
  }),
  Search: Route.make("/search", {
    search: { q: Schema.optional(Schema.String) },
  }),
  PdfCore: Route.make("/pdf-core"),
  SignFree: Route.make("/assine-documentos-gratis"),
  BatchTool: Route.make("/assinar-pdf-em-lote"),
  RubricTool: Route.make("/rubricar-pdf"),
  VerifyTool: Route.make("/verificar-assinatura-pdf"),
  CertificateTool: Route.make("/ler-certificado-pfx"),
  XmlTool: Route.make("/assinar-xml-com-certificado-a1"),
  NotFound: Route.make("/*"),
});

export type AppRoute = typeof AppRoute.Type;

export const homePath = () => AppRoute.printPath(AppRoute.Home());

export const pagePath = (path: string) => `/${path}`;

export const toolPaths: ReadonlyArray<string> = [
  AppRoute.SignFree(),
  AppRoute.BatchTool(),
  AppRoute.RubricTool(),
  AppRoute.VerifyTool(),
  AppRoute.CertificateTool(),
  AppRoute.XmlTool(),
].map((route) => AppRoute.printPath(route));

export const legacyLocaleRedirect = (pathname: string) => {
  const match = /^\/(?:en-US|pt-BR)(\/.*)?$/.exec(pathname);
  if (match === null) return undefined;
  const rest = match[1] ?? "/";
  return rest === "/sign-free" ? "/assine-documentos-gratis" : rest;
};
