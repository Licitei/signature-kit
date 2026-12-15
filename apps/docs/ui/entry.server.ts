import { Router } from "effect/ui";
import type { Renderer } from "effect/ui";
import { HtmlServer } from "effect/ui/html";
import { Effect, Option, Schema } from "effect";
import { App } from "./App";
import { AppRoute } from "./routes";
import { agentMeta, agentResponse } from "./agents";
import { notFoundPage } from "./not-found";
import { createArticleCatalog } from "./articles";
import { contentPaths, resolveContent } from "./content";
import { feedbackResponse } from "./feedback-server";
import { feedArtifacts, feedResponse } from "./feeds-server";
import { siteOrigin } from "./site-origin";
import { toolPageAt, toolPages, toolPageStructuredData } from "./tool-pages";
import { pdfCoreDescription, pdfCorePath, pdfCoreStructuredData } from "./pdf-core-page";
import { themeBootScript } from "./theme";
import geistFont from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url";
import geistMonoFont from "@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2?url";

export const PageAssets = Schema.Struct({
  scripts: Schema.Array(Schema.String),
  styles: Schema.Array(Schema.String),
  inlineStyles: Schema.optional(Schema.Array(Schema.String)),
  modulePreloads: Schema.Array(Schema.String),
});
export type PageAssets = typeof PageAssets.Type;

const intentLoader = (src: string) =>
  [
    `const entry = ${JSON.stringify(src)};`,
    `const intents = ["pointermove", "pointerdown", "touchstart", "keydown", "wheel", "scroll", "focusin", "dragenter"];`,
    `const hydration = { loading: undefined, ready: false };`,
    `const hydrate = () => {`,
    `  if (hydration.loading !== undefined) return hydration.loading;`,
    `  for (const name of intents) removeEventListener(name, hydrate, true);`,
    `  hydration.loading = import(entry).then(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done)))).then(() => { hydration.ready = true; });`,
    `  return hydration.loading;`,
    `};`,
    `for (const name of intents) addEventListener(name, hydrate, { capture: true, passive: true });`,
    `const scheduleIdle = () => {`,
    `  if (typeof requestIdleCallback === "function") requestIdleCallback(() => hydrate(), { timeout: 2000 });`,
    `  else setTimeout(() => hydrate(), 1200);`,
    `};`,
    `if (document.readyState === "complete") scheduleIdle();`,
    `else addEventListener("load", scheduleIdle, { once: true });`,
    `addEventListener("click", (event) => {`,
    `  if (hydration.ready) return;`,
    `  const target = typeof event.target?.closest === "function" ? event.target.closest("button, [data-overlay], [aria-haspopup]") : null;`,
    `  if (target === null) return;`,
    `  event.preventDefault();`,
    `  event.stopPropagation();`,
    `  hydrate().then(() => target.click());`,
    `}, true);`,
  ].join("\n");

export const documentShell = (page: {
  readonly html: string;
  readonly head: string;
  readonly state: Renderer.State;
  readonly htmlAttributes: string;
  readonly bodyAttributes: string;
  readonly assets: PageAssets;
  readonly containerAttributes?: string;
}) => `<!doctype html>
<html ${page.htmlAttributes}>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <script>${themeBootScript}</script>
    <style>@layer theme, base, components, utilities;</style>
    ${page.assets.styles.map((href) => `<link rel="stylesheet" href="${href}" />`).join("\n    ")}
    ${(page.assets.inlineStyles ?? []).map((css) => `<style>${css.replaceAll("</style", "<\\/style")}</style>`).join("\n    ")}
    ${page.assets.modulePreloads.map((href) => `<link rel="modulepreload" href="${href}" />`).join("\n    ")}
    ${page.head}
  </head>
  <body ${page.bodyAttributes}>
    <div data-eui-app${page.containerAttributes ?? ""}>${page.html}</div>
    <script type="application/json" id="eui-state">${HtmlServer.serializeState(page.state)}</script>
    ${page.assets.scripts.map((src) => `<script type="module">${intentLoader(src)}</script>`).join("\n    ")}
  </body>
</html>`;

const catalog = createArticleCatalog({ paths: contentPaths, resolve: resolveContent });

const escapeAttribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

const metaTag = (key: string, value: string, property = false) =>
  `<meta ${property ? "property" : "name"}="${key}" content="${escapeAttribute(value)}">`;

const articleAt = (path: string) => {
  const articleMatch = /^\/(blog|changelog)\/([^/]+)$/.exec(path);
  if (articleMatch === null) return undefined;
  const section = articleMatch[1] === "blog" ? "blog" : "changelog";
  const slug =
    catalog.articles(section).find((entry) => encodeURIComponent(entry.slug) === articleMatch[2])
      ?.slug ?? "";
  if (slug === "tags") return undefined;
  return resolveContent(section, slug);
};

export const pageDescription = (path: string): string => {
  const article = articleAt(path);
  const docs =
    path === "/docs" || path.startsWith("/docs/")
      ? resolveContent("docs", path.slice(6))
      : undefined;
  const tagPath = path === "/blog/tags" || path.startsWith("/blog/tags/");
  return (
    article?.description ??
    docs?.description ??
    (tagPath
      ? "Explore os artigos por assunto."
      : path === "/blog"
        ? "Artigos sobre assinatura digital no Brasil, TypeScript e Effect."
        : path === "/changelog"
          ? "Notas de versão dos pacotes do SignatureKit."
          : path === pdfCorePath
            ? pdfCoreDescription
            : toolPageAt(path) !== undefined
              ? (toolPageAt(path)?.description ?? "")
              : path === "/search"
                ? "Busque na documentação do SignatureKit."
                : "Assine PDFs com certificado ICP-Brasil no navegador. O SignatureKit 2.0 é de código aberto e roda localmente.")
  );
};

export const ogImagePath = (path: string): string => `${path === "/" ? "/index" : path}.webp`;

export const ogImageSize = { width: 1200, height: 630 };

export const ogSection = (path: string): string => {
  if (path === "/") return "SignatureKit";
  if (path === "/docs" || path.startsWith("/docs/")) return "Documentação";
  if (path.startsWith("/blog/tags")) return "Blog · Tags";
  if (path === "/blog" || path.startsWith("/blog/")) return "Blog";
  if (path === "/changelog" || path.startsWith("/changelog/")) return "Changelog";
  if (path === pdfCorePath) return "pdf-core";
  if (toolPageAt(path) !== undefined) return "Ferramentas";
  if (path === "/search") return "Busca";
  return "SignatureKit";
};

export const metadataHead = (path: string, title: string): string => {
  const isArticle = articleAt(path) !== undefined;
  const description = pageDescription(path);
  return [
    metaTag("og:site_name", "SignatureKit", true),
    metaTag("og:type", isArticle ? "article" : "website", true),
    metaTag("og:locale", "pt_BR", true),
    metaTag("og:title", title, true),
    metaTag("og:image", `${siteOrigin}${ogImagePath(path)}`, true),
    metaTag("og:image:type", "image/webp", true),
    metaTag("og:image:width", String(ogImageSize.width), true),
    metaTag("og:image:height", String(ogImageSize.height), true),
    metaTag("og:image:alt", title, true),
    metaTag("twitter:card", "summary_large_image"),
    metaTag("twitter:title", title),
    metaTag("twitter:image", `${siteOrigin}${ogImagePath(path)}`),
    ...(description !== ""
      ? [
          metaTag("description", description),
          metaTag("og:description", description, true),
          metaTag("twitter:description", description),
        ]
      : []),
    ...(path === "/search" ? [metaTag("robots", "noindex")] : []),
  ].join("");
};

export const structuredDataHead = (path: string): string => {
  const toolPage = toolPageAt(path);
  const structuredData =
    path === pdfCorePath
      ? pdfCoreStructuredData(siteOrigin)
      : toolPage === undefined
        ? undefined
        : toolPageStructuredData(toolPage, siteOrigin);
  return structuredData === undefined
    ? ""
    : `<script type="application/ld+json">${JSON.stringify(structuredData).replaceAll("<", "\\u003c")}</script>`;
};

export const staticHead = (path: string): string => {
  const agentTags = Object.entries(agentMeta)
    .map(([key, value]) => `<meta name="agent:${key}" content="${escapeAttribute(value)}">`)
    .join("");
  const markdownLink =
    path === "/docs" || path.startsWith("/docs/")
      ? `<link rel="alternate" type="text/markdown" href="${path}.md">`
      : "";
  const lightPage = toolPages.find((page) => `/${page.path}` === path)?.tone === "light";
  const heroPreload = lightPage
    ? ""
    : '<link rel="preload" as="image" href="/landing/hero-chapada.webp" fetchpriority="high">';
  return `<link rel="icon" type="image/svg+xml" href="/favicon.svg">${heroPreload}<link rel="preload" as="font" type="font/woff2" href="${geistFont}" crossorigin><link rel="preload" as="font" type="font/woff2" href="${geistMonoFont}" crossorigin>${agentTags}${markdownLink}<link rel="help" type="text/plain" href="/llms.txt"><script type="module">addEventListener("load", () => setTimeout(() => import("/webmcp.js")), { once: true });</script>`;
};

export const titleFromHead = (head: string) => /<title[^>]*>([^<]*)<\/title>/.exec(head)?.[1];

export const renderPage = (url: string, assets: PageAssets) =>
  Effect.gen(function* () {
    const rendered = yield* HtmlServer.renderToHtml(App, Router.props(AppRoute), {
      static: true,
    });
    const path = new URL(url, siteOrigin).pathname;
    const title = titleFromHead(rendered.head) ?? "SignatureKit";
    return documentShell({
      html: rendered.html,
      head: `${rendered.head}${metadataHead(path, title)}${structuredDataHead(path)}${staticHead(path)}`,
      state: rendered.state,
      htmlAttributes: rendered.htmlAttributes,
      bodyAttributes: rendered.bodyAttributes,
      assets,
    });
    // [allow-provide: server entry assembles the static router per request]
  }).pipe(Effect.provide(Router.static({ routes: AppRoute, url })));

export const isKnownPath = (path: string): boolean => {
  if (path === "/" || path === "/search") return true;
  if (path === pdfCorePath) return true;
  if (toolPageAt(path) !== undefined) return true;
  if (path === "/docs" || path.startsWith("/docs/"))
    return resolveContent("docs", path.slice(6)) !== undefined;
  if (path === "/blog" || path === "/changelog") return true;
  if (path === "/blog/tags") return true;
  if (path.startsWith("/blog/tags/"))
    return catalog.blogTags().some((tag) => encodeURIComponent(tag.slug) === path.slice(11));
  const section = path.startsWith("/blog/")
    ? "blog"
    : path.startsWith("/changelog/")
      ? "changelog"
      : undefined;
  if (section !== undefined)
    return catalog
      .articles(section)
      .some((entry) => `/${section}/${encodeURIComponent(entry.slug)}` === path);
  return false;
};

export const handleServerRequest = (
  request: Request,
  assets: PageAssets,
): Effect.Effect<Response | undefined> =>
  Effect.gen(function* () {
    const url = new URL(request.url);
    const path = url.pathname;
    const agent = yield* agentResponse(request);
    if (agent !== undefined) return agent;
    const feedback = yield* feedbackResponse(request);
    if (feedback !== undefined) return feedback;
    const feed = yield* feedResponse(request);
    if (feed !== undefined) return feed;
    if ((request.method === "GET" || request.method === "HEAD") && isKnownPath(path)) {
      const html = yield* renderPage(path, assets);
      return new Response(request.method === "HEAD" ? null : html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=86400",
        },
      });
    }
    return undefined;
  });

export const routeModules = (path: string): ReadonlyArray<string> => {
  const toolPage = toolPageAt(path);
  if (toolPage?.kind === "signer") return ["ui/signer/component.ts"];
  if (path === pdfCorePath) return ["ui/tools/pdfcore.ts"];
  if (toolPage === undefined) return [];
  return [`ui/tools/${toolPage.kind === "jpg" ? "images" : toolPage.kind}.ts`];
};

export const notFoundHtml = notFoundPage(geistFont);

export const BuildManifest = Schema.Struct({
  schemaVersion: Schema.Literal(3),
  client: Schema.String,
  prerendered: Schema.Array(Schema.String),
  assets: PageAssets,
});
export type BuildManifest = typeof BuildManifest.Type;

export const decodeBuildManifest = (input: unknown): Promise<BuildManifest> =>
  // effect-boundary: the self-contained server bundle carries its own Effect runtime [allow-run: Bun host boundary]
  Effect.runPromise(Schema.decodeUnknownEffect(BuildManifest)(input));

export const serveRequest = (request: Request, assets: PageAssets): Promise<Response | undefined> =>
  // effect-boundary: the self-contained server bundle carries its own Effect runtime [allow-run: Bun host boundary]
  Effect.runPromise(handleServerRequest(request, assets));

class MalformedRequestPathError extends Schema.TaggedError<
  MalformedRequestPathError,
  { readonly brand: unique symbol }
>()("MalformedRequestPathError", {}) {}

export const decodeRequestPath = (path: string): string | undefined =>
  Option.getOrUndefined(
    // [allow-run: Bun host boundary]
    Effect.runSync(
      Effect.option(
        Effect.try({
          try: () => decodeURIComponent(path),
          catch: () => new MalformedRequestPathError({}),
        }),
      ),
    ),
  );

export const renderPageHtml = (path: string, assets: PageAssets): Promise<string> =>
  // effect-boundary: the self-contained server bundle carries its own Effect runtime [allow-run: build script boundary]
  Effect.runPromise(renderPage(path, assets));

export const buildFeedArtifacts = () =>
  // effect-boundary: the self-contained server bundle carries its own Effect runtime [allow-run: build script boundary]
  Effect.runPromise(feedArtifacts());

export { prerenderPaths } from "./prerender";
