import { Router } from "@effect/ui";
import { HtmlServer } from "@effect/ui/html";
import { Effect } from "effect";
import { App } from "./App";
import { AppRoute, homePath } from "./routes";

export interface PageAssets {
  readonly scripts: ReadonlyArray<string>;
  readonly styles: ReadonlyArray<string>;
  readonly modulePreloads: ReadonlyArray<string>;
}

export const documentShell = (page: {
  readonly html: string;
  readonly head: string;
  readonly state: unknown;
  readonly htmlAttributes: string;
  readonly bodyAttributes: string;
  readonly assets: PageAssets;
  readonly containerAttributes?: string;
}) => `<!doctype html>
<html ${page.htmlAttributes}>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    ${page.assets.styles.map((href) => `<link rel="stylesheet" href="${href}" />`).join("\n    ")}
    ${page.assets.modulePreloads.map((href) => `<link rel="modulepreload" href="${href}" />`).join("\n    ")}
    ${page.head}
  </head>
  <body ${page.bodyAttributes}>
    <div data-eui-app${page.containerAttributes ?? ""}>${page.html}</div>
    <script type="application/json" id="eui-state">${HtmlServer.serializeState(
      page.state as Parameters<typeof HtmlServer.serializeState>[0],
    )}</script>
    ${page.assets.scripts.map((src) => `<script type="module" src="${src}"></script>`).join("\n    ")}
  </body>
</html>`;

export const renderPage = (url: string, assets: PageAssets) =>
  Effect.gen(function* () {
    const rendered = yield* HtmlServer.renderToHtml(App, Router.props(AppRoute), {
      static: true,
    });
    return documentShell({
      html: rendered.html,
      head: rendered.head,
      state: rendered.state,
      htmlAttributes: rendered.htmlAttributes,
      bodyAttributes: rendered.bodyAttributes,
      assets,
    });
  }).pipe(Effect.provide(Router.static({ routes: AppRoute, url })));

export const redirectFor = (path: string): string | undefined =>
  path === "/" ? homePath("en-US") : undefined;
