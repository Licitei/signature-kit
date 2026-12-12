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
  CompressTool: Route.make("/comprimir-pdf"),
  SplitTool: Route.make("/dividir-pdf"),
  MergeTool: Route.make("/juntar-pdf"),
  OrganizeTool: Route.make("/organizar-pdf"),
  MarkdownTool: Route.make("/pdf-para-markdown"),
  LetterheadTool: Route.make("/papel-timbrado"),
  BadgeTool: Route.make("/selo-de-assinatura"),
  ImagesTool: Route.make("/pdf-para-jpg"),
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
  AppRoute.CompressTool(),
  AppRoute.SplitTool(),
  AppRoute.MergeTool(),
  AppRoute.OrganizeTool(),
  AppRoute.MarkdownTool(),
  AppRoute.LetterheadTool(),
  AppRoute.BadgeTool(),
  AppRoute.ImagesTool(),
].map((route) => AppRoute.printPath(route));
