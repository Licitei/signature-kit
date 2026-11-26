import { Command, Head, Mount, Router, UiSchema } from "@effect/ui";
import { Html, HtmlHead, HtmlSubscription } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import en from "../messages/en-US.json";
import pt from "../messages/pt-BR.json";
import { createArticleCatalog } from "./articles";
import { BatchDemoMount, BatchDemoState, batchDemoView, initialBatchDemo } from "./batch-demo";
import { ComposePreviewMount, ComposeTemplate, previewChoices } from "./compose-preview";
import { contentPaths, docsNavigation, resolveContent } from "./content";
import { installFeedbackSelection, submitFeedbackEffect, submitTextFeedbackEffect } from "./feedback";
import { brandMark, homeView } from "./home";
import { renderContent } from "./render-content";
import { AppRoute, homePath, pagePath, type Locale } from "./routes";
import { searchDocs } from "./search";
import { siteOrigin } from "./site-origin";
import { overlay } from "../foldkit/styles/overlay";
import { prose } from "../foldkit/styles/prose";
import { shell } from "../foldkit/styles/shell";
import { darkTheme } from "../foldkit/styles/tokens.stylex";
import { cx } from "./styles";
import { LoadTheme, SaveTheme, Theme } from "./theme";

export const OverlayKind = Schema.Literals(["menu", "search"]);
export type OverlayKind = typeof OverlayKind.Type;

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ToggledTheme: {},
  ThemeLoaded: { theme: Theme },
  BatchDemoChanged: { batch: BatchDemoState },
  ComposeTemplateSelected: { template: ComposeTemplate },
  ComposePreviewFinished: { ok: Schema.Boolean },
  QueryChanged: { value: Schema.String },
  SearchSubmitted: {},
  TextFeedbackSubmitted: {},
  FeedbackSubmitted: { opinion: Schema.Literals(["good", "bad"]) },
  FeedbackFinished: { ok: Schema.Boolean },
  OverlayRequested: { kind: OverlayKind },
  OverlayCloseRequested: {},
  LanguageToggled: {},
  LanguageClosed: {},
});
export type AppMessage = typeof AppMessage.Type;

const SubmitFeedbackCommand = Command.make(
  "SubmitFeedbackCommand",
  { args: { route: Schema.String, opinion: Schema.Literals(["good", "bad"]) } },
  ({ route, opinion }) =>
    submitFeedbackEffect(route, opinion).pipe(
      Effect.map((ok) => AppMessage.FeedbackFinished({ ok })),
    ),
);


const SubmitTextFeedbackCommand = Command.make(
  "SubmitTextFeedbackCommand",
  { args: { route: Schema.String } },
  ({ route }) =>
    submitTextFeedbackEffect(route).pipe(
      Effect.map((ok) => AppMessage.FeedbackFinished({ ok })),
    ),
);

const Model = Schema.Struct({
  route: AppRoute,
  theme: Theme,
  query: Schema.String,
  feedbackStatus: Schema.Literals(["idle", "sending", "success", "error"]),
  overlayOpen: Schema.Boolean,
  overlayKind: OverlayKind,
  languageOpen: Schema.Boolean,
  batchDemo: BatchDemoState,
  composeTemplate: ComposeTemplate,
  composeStatus: Schema.Literals(["loading", "ready", "error"]),
});

const copy = (locale: Locale) => (locale === "pt-BR" ? pt : en);

const localeOf = (route: AppRoute): Locale =>
  route._tag === "NotFound" ? "en-US" : route.params.locale;

const routePath = (route: AppRoute): string => AppRoute.print(route).replace(/^\/[a-z]{2}-[A-Z]{2}/, "");

const currentRouteOf = (route: AppRoute): string => AppRoute.print(route);

export const App = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Model,
  message: AppMessage,
}).make({
  init: ($) => {
    const query = $.props.route._tag === "Search" ? ($.props.route.search.q ?? "") : "";
    return {
      route: $.props.route,
      theme: "light",
      query,
      feedbackStatus: "idle",
      overlayOpen: false,
      overlayKind: "menu",
      languageOpen: false,
      batchDemo: initialBatchDemo,
      composeTemplate: "contract",
      composeStatus: "loading",
    };
  },
  update: {
    ChangedRoute: ($, { route }) =>
      $.evolve({
        route,
        overlayOpen: false,
        languageOpen: false,
        feedbackStatus: "idle",
        query: route._tag === "Search" ? (route.search.q ?? "") : $.model.query,
      }),
    ToggledTheme: ($) => {
      const theme = $.model.theme === "light" ? "dark" : "light";
      return $.evolve({ theme }).run(SaveTheme.make({ theme }));
    },
    ThemeLoaded: ($, { theme }) => $.evolve({ theme }),
    BatchDemoChanged: ($, { batch }) => $.evolve({ batchDemo: batch }),
    ComposeTemplateSelected: ($, { template }) => $.evolve({ composeTemplate: template }),
    ComposePreviewFinished: ($, { ok }) => $.evolve({ composeStatus: ok ? "ready" : "error" }),
    QueryChanged: ($, { value }) => $.evolve({ query: value.slice(0, 200) }),
    SearchSubmitted: ($) => $,
    TextFeedbackSubmitted: ($) =>
      $.evolve({ feedbackStatus: "sending" }).run(
        SubmitTextFeedbackCommand.make({ route: currentRouteOf($.model.route) }),
      ),
    FeedbackSubmitted: ($, { opinion }) =>
      $.evolve({ feedbackStatus: "sending" }).run(
        SubmitFeedbackCommand.make({ route: currentRouteOf($.model.route), opinion }),
      ),
    FeedbackFinished: ($, { ok }) => $.evolve({ feedbackStatus: ok ? "success" : "error" }),
    OverlayRequested: ($, { kind }) => $.evolve({ overlayOpen: true, overlayKind: kind }),
    OverlayCloseRequested: ($) => $.evolve({ overlayOpen: false }),
    LanguageToggled: ($) => $.evolve({ languageOpen: (open) => !open }),
    LanguageClosed: ($) => $.evolve({ languageOpen: false }),
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
    HtmlSubscription.shortcuts([
      { key: "k", mod: true, message: AppMessage.OverlayRequested({ kind: "search" }) },
    ]),
  ],
  head: ($) => {
    const model = $.model;
    return [
      HtmlHead.lang(localeOf(model.route)),
      Head.title(titleOf(model)),
      HtmlHead.link({ rel: "canonical", href: `${siteOrigin}${AppRoute.print(model.route)}` }),
    ];
  },
  view: (h, model) => {
    const locale = localeOf(model.route);
    const text = copy(locale);
    const ptLocale = locale === "pt-BR";
    const path = routePath(model.route);
    const { blogTags, resolveArticle } = catalog;

    const docsPath = model.route._tag === "Docs" ? model.route.params["*"] : undefined;
    const docs = docsPath !== undefined;
    const content = docs ? resolveContent(locale, "docs", docsPath ?? "") : undefined;
    const section =
      model.route._tag === "Blog" || model.route._tag === "BlogArticle" || model.route._tag === "BlogTag" || model.route._tag === "BlogTags"
        ? "blog"
        : model.route._tag === "Changelog" || model.route._tag === "ChangelogEntry"
          ? "changelog"
          : undefined;
    const tagRoute = model.route._tag === "BlogTags" || model.route._tag === "BlogTag";
    const articleSlug =
      model.route._tag === "BlogArticle" || model.route._tag === "ChangelogEntry"
        ? model.route.params.slug
        : undefined;
    const article =
      section !== undefined && articleSlug !== undefined ? resolveArticle(locale, section, articleSlug) : undefined;
    const heading = section === "blog" ? "Blog" : "Changelog";
    const currentRoute = currentRouteOf(model.route);

    const languagePath = (target: Locale): string => {
      const route = model.route;
      if (route._tag === "BlogTag" && !blogTags(target).some((entry) => entry.slug === route.params.slug))
        return pagePath(target, "blog/tags");
      return pagePath(target, path === "" ? "" : path.replace(/^\//, ""));
    };

    const footerColumns = [
      {
        title: text.footer_nav_product,
        links: [{ label: text.nav_docs, href: pagePath(locale, "docs") }],
      },
      {
        title: text.footer_nav_resources,
        links: [
          { label: "Blog", href: pagePath(locale, "blog") },
          { label: "Changelog", href: pagePath(locale, "changelog") },
          { label: text.footer_search, href: pagePath(locale, "search") },
        ],
      },
      {
        title: text.footer_nav_project,
        links: [
          { label: "GitHub", href: "https://github.com/Licitei/signature-kit" },
          { label: text.footer_issues, href: "https://github.com/Licitei/signature-kit/issues" },
          { label: "Licitei", href: "https://licitei.com.br" },
        ],
      },
    ];

    const navLink = (label: string, href: string) =>
      h.a
          .attr("href", href)
          .attr("aria-current", href === currentRoute ? "page" : undefined).attr("class", cx(shell.navLink,)).children(label);

    return h.div.attr("class", cx("site",shell.site,model.theme === "dark" && darkTheme))
      .attr("data-theme", model.theme)
      .onMount(LoadTheme({}).pipe(Mount.map((theme) => AppMessage.ThemeLoaded({ theme }))))
      .children(
        h.header.attr("class", cx("header",shell.header)).children(
          h.a.attr("href", homePath(locale)).attr("class", cx("brand",shell.brand)).children(brandMark(h), "SignatureKit"),
          h.nav.attr("class", cx("navigation",shell.navigation))
            .attr("aria-label", ptLocale ? "Navegação principal" : "Primary navigation")
            .children(
              navLink(text.nav_docs, pagePath(locale, "docs")),
              navLink("Blog", pagePath(locale, "blog")),
              navLink("Changelog", pagePath(locale, "changelog")),
            ),
          h.div.attr("class", cx(shell.headerEnd)).children(
            h.a
                .attr("href", pagePath(locale, "search"))
                .attr("data-overlay", "search")
                .attr("aria-keyshortcuts", "Meta+K Control+K")
                .on("click", AppMessage.OverlayRequested({ kind: "search" }), { preventDefault: "always" }).attr("class", cx(shell.searchButton,)).children(
              h.span.attr("class", cx(shell.wideOnly)).children(text.footer_search),
              h.kbd.attr("class", cx(shell.kbd)).children("⌘K"),
            ),
            h.button
              .attr("aria-label", ptLocale ? "Alternar tema" : "Toggle theme")
              .attr("id", "theme-switch")
              .attr("role", "switch")
              .attr("aria-checked", model.theme === "dark" ? "true" : "false")
              .on("click", AppMessage.ToggledTheme())
              .class("")
              .children(model.theme === "light" ? "☾" : "☀"),
            h.div.children(
              h.button
                  .attr("aria-expanded", model.languageOpen ? "true" : "false")
                  .attr("aria-haspopup", "true")
                  .attr("aria-label", ptLocale ? "Idioma" : "Language")
                  .on("click", AppMessage.LanguageToggled()).attr("class", cx("language",shell.language,)).children(locale),
              model.languageOpen
                ? h.div.attr("class", cx("languages",shell.languages)).children(
                    h.a.attr("href", languagePath("en-US")).attr("lang", "en-US").attr("class", cx(shell.languageLink)).children(
                      "English",
                    ),
                    h.a.attr("href", languagePath("pt-BR")).attr("lang", "pt-BR").attr("class", cx(shell.languageLink)).children(
                      "Português",
                    ),
                  )
                : null,
            ),
            h.a.attr("href", "https://github.com/Licitei/signature-kit").attr("class", cx(shell.pill,shell.wideOnly)).children(
              "GitHub",
            ),
            h.a
                .attr("href", "#site-footer")
                .attr("data-overlay", "menu")
                .attr("aria-label", text.menu)
                .on("click", AppMessage.OverlayRequested({ kind: "menu" }), { preventDefault: "always" }).attr("class", cx(shell.pill,shell.compactOnly,)).children("☰"),
          ),
        ),
        h.main.children(
          model.route._tag === "Search"
            ? searchPage(h, model, locale)
            : tagRoute
              ? tagsPage(h, model, locale)
              : section !== undefined
                ? sectionPage(h, model, locale, section, article)
                : docs && content !== undefined
                  ? docsPage(h, model, locale, content)
                  : model.route._tag === "Home"
                    ? homeView(h, locale)
                    : notFoundPage(h, locale),
        ),
        h.footer.attr("class", cx("footer",shell.footer)).attr("id", "site-footer").children(
          h.div.attr("class", cx(shell.footerColumns)).children(
            footerColumns.map((column) =>
              h.nav.attr("class", cx(shell.footerNav)).attr("aria-label", column.title).children(
                h.h2.attr("class", cx(shell.footerTitle)).children(column.title),
                column.links.map((link) =>
                  h.a.attr("href", link.href).attr("aria-current", link.href === currentRoute ? "page" : undefined).attr("class", cx(shell.footerLink,)).children(link.label),
                ),
              ),
            ),
          ),
          h.div.attr("class", cx(shell.footerBottom)).children(
            h.a.attr("href", homePath(locale)).attr("class", cx(shell.brand)).children(brandMark(h), "SignatureKit"),
            h.p.attr("class", cx(shell.footerMeta)).children(text.footer_copyright),
          ),
        ),
        overlayView(h, model, text),
      );
  },
});

const catalog = createArticleCatalog({ paths: contentPaths, resolve: resolveContent });

const titleOf = (model: typeof Model.Type): string => {
  const locale = localeOf(model.route);
  if (model.route._tag === "Home")
    return locale === "pt-BR"
      ? "SignatureKit — Assinaturas digitais nativas em Effect para TypeScript"
      : "SignatureKit — Effect-native digital signatures for TypeScript";
  return "SignatureKit";
};

const notFoundPage = (h: Html.H<AppMessage>, locale: Locale) =>
  h.section.attr("class", cx("docs-content",prose.content)).children(
    h.h1.children(locale === "pt-BR" ? "Página não encontrada" : "Page not found"),
  );

const searchPage = (h: Html.H<AppMessage>, model: typeof Model.Type, locale: Locale) => {
  const results = searchDocs(locale, model.query);
  return h.section.attr("class", cx("docs-content",prose.content)).children(
    h.h1.children(locale === "pt-BR" ? "Buscar na documentação" : "Search documentation"),
    h.form
      .attr("method", "get")
      .attr("action", pagePath(locale, "search"))
      .attr("role", "search")
      .children(
        h.label.children(
          locale === "pt-BR" ? "Termos de busca" : "Search terms",
          h.input
            .attr("id", "docs-search")
            .attr("name", "q")
            .attr("type", "search")
            .attr("maxlength", "200")
            .class("ph-no-capture")
            .value(model.query)
            .on("input", ({ value }) => AppMessage.QueryChanged({ value })),
        ),
        h.button.attr("type", "submit").children(locale === "pt-BR" ? "Buscar" : "Search"),
      ),
    model.query.trim() === ""
      ? h.p.children(locale === "pt-BR" ? "Digite um termo para buscar." : "Enter a search term.")
      : results.length === 0
        ? h.p.children(locale === "pt-BR" ? "Nenhum resultado encontrado." : "No results found.")
        : h.ul.children(
            results.map((result) =>
              h.li.children(
                h.a
                  .attr("href", result.href)
                  .children(result.title, ...(result.heading !== "" ? [` — ${result.heading}`] : [])),
                h.p.children(result.excerpt),
              ),
            ),
          ),
  );
};

const tagsPage = (h: Html.H<AppMessage>, model: typeof Model.Type, locale: Locale) => {
  const { blogTags } = catalog;
  const route = model.route;
  const tag =
    route._tag === "BlogTag"
      ? blogTags(locale).find((entry) => entry.slug === route.params.slug)
      : undefined;
  return h.article.attr("class", cx("docs-content",prose.content)).children(
    h.h1.children(tag?.tag ?? (locale === "pt-BR" ? "Tags do blog" : "Blog tags")),
    h.p.children(locale === "pt-BR" ? "Explore os artigos por assunto." : "Explore articles by topic."),
    h.ul.children(
      tag !== undefined
        ? tag.entries.map((entry) => h.li.children(h.a.attr("href", entry.href).children(entry.title)))
        : blogTags(locale).map((entry) =>
            h.li.children(
              h.a
                .attr("href", pagePath(locale, `blog/tags/${encodeURIComponent(entry.slug)}`))
                .children(entry.tag),
            ),
          ),
    ),
  );
};

const sectionPage = (
  h: Html.H<AppMessage>,
  model: typeof Model.Type,
  locale: Locale,
  section: "blog" | "changelog",
  article: ReturnType<ReturnType<typeof createArticleCatalog>["resolveArticle"]>,
) => {
  const { articles } = catalog;
  const heading = section === "blog" ? "Blog" : "Changelog";
  return h.article.attr("class", cx("docs-content",prose.content)).children(
    article !== undefined
      ? [
          h.h1.children(article.title),
          ...(article.date !== "" ? [h.p.children(article.date)] : []),
          ...(article.description !== undefined && article.description !== ""
            ? [h.p.children(article.description)]
            : []),
          ...renderContent(article.nodes, h),
        ]
      : [
          h.h1.children(heading),
          ...(section === "blog"
            ? [
                h.a
                  .attr("href", pagePath(locale, "blog/tags"))
                  .children(locale === "pt-BR" ? "Tags do blog" : "Blog tags"),
              ]
            : []),
          h.p.children(
            section === "blog"
              ? locale === "pt-BR"
                ? "Artigos sobre assinaturas digitais e SignatureKit."
                : "Articles about digital signatures and SignatureKit."
              : locale === "pt-BR"
                ? "Notas de versão dos pacotes SignatureKit."
                : "Release notes for SignatureKit packages.",
          ),
          h.ul.children(
            articles(locale, section).map((entry) =>
              h.li.children(
                h.a.attr("href", entry.href).children(entry.title),
                ...(entry.date !== "" ? [h.p.children(entry.date)] : []),
                ...(entry.description !== undefined && entry.description !== ""
                  ? [h.p.children(entry.description)]
                  : []),
              ),
            ),
          ),
        ],
  );
};

const docsPage = (
  h: Html.H<AppMessage>,
  model: typeof Model.Type,
  locale: Locale,
  content: NonNullable<ReturnType<typeof resolveContent>>,
) => {
  const ptLocale = locale === "pt-BR";
  const path = model.route._tag === "Docs" ? `/docs/${model.route.params["*"]}` : "";
  const currentRoute = currentRouteOf(model.route);
  return h.div.attr("class", cx("docs-layout",prose.layout)).children(
    h.div.attr("class", cx("docs-navigation",prose.navigation)).children(
      docsNavigation(locale).map((group) =>
        h.nav.attr("aria-label", group.title).children(
          h.h2.attr("class", cx(prose.navTitle)).children(group.title),
          h.ul.attr("class", cx(prose.navList)).children(
            group.links.map((link) =>
              h.li.children(
                h.a.attr("href", link.href).attr("aria-current", link.href === currentRoute ? "page" : undefined).attr("class", cx(prose.navLink,)).children(link.title),
              ),
            ),
          ),
        ),
      ),
    ),
    h.article.attr("class", cx("docs-content",prose.content)).children(
      h.div.attr("data-feedback-content", "").children(
        h.h1.children(content.title),
        ...(content.description !== undefined && content.description !== ""
          ? [h.p.children(content.description)]
          : []),
        ...renderContent(content.nodes, h),
        path === "/docs/batch"
          ? batchDemoView(
              h,
              model.batchDemo,
              ptLocale,
              h.div
                .onMount(
                  BatchDemoMount({}).pipe(
                    Mount.map((batch) => AppMessage.BatchDemoChanged({ batch })),
                  ),
                ),
            )
          : null,
        path === "/docs/compose"
          ? [
              h.div.children(
                previewChoices.map(({ id, pt: ptLabel, en: enLabel }) =>
                  h.button
                      .attr("aria-pressed", id === model.composeTemplate ? "true" : "false")
                      .on("click", AppMessage.ComposeTemplateSelected({ template: id })).attr("class", cx(shell.pill,)).children(ptLocale ? ptLabel : enLabel),
                ),
              ),
              h.p.attr("role", "status").children(
                model.composeStatus === "ready"
                  ? ""
                  : model.composeStatus === "error"
                    ? ptLocale
                      ? "Não foi possível gerar o PDF."
                      : "Could not generate the PDF."
                    : ptLocale
                      ? "Gerando PDF…"
                      : "Generating PDF…",
              ),
              h.div
                .onMount(
                  ComposePreviewMount({}).pipe(
                    Mount.map(({ ok }) => AppMessage.ComposePreviewFinished({ ok })),
                  ),
                )
                .children(
                  previewChoices.map(({ id, pages }) =>
                    h.div
                      .key(id)
                      .attr("data-compose-template", id)
                      .attr("hidden", id !== model.composeTemplate ? "" : undefined)
                      .children(
                        Array.from({ length: pages }, (_, index) =>
                          h.el("canvas")
                            .style({ display: "block", maxWidth: "100%", height: "auto", marginBlock: "16px" })
                            .attr(
                              "aria-label",
                              ptLocale ? `Página ${index + 1}` : `Page ${index + 1}`,
                            ),
                        ),
                      ),
                  ),
                ),
            ]
          : null,
      ),
      h.section.attr("class", cx("ph-no-capture",prose.feedback))
        .attr("data-analytics-sensitive", "true")
        .children(
          h.h2.children(ptLocale ? "Como está este guia?" : "How is this guide?"),
          h.el("textarea")
            .attr("id", "feedback-message")
            .attr("data-feedback-message", "")
            .attr("maxlength", "2000")
            .attr("aria-label", ptLocale ? "Comentário" : "Comment"),
          h.button.on("click", AppMessage.FeedbackSubmitted({ opinion: "good" })).attr("class", cx(shell.ghost,)).children(ptLocale ? "Bom" : "Good"),
          h.button.on("click", AppMessage.FeedbackSubmitted({ opinion: "bad" })).attr("class", cx(shell.ghost,)).children(ptLocale ? "Ruim" : "Bad"),
          h.button.on("click", AppMessage.TextFeedbackSubmitted()).attr("class", cx(shell.ghost,)).children(ptLocale ? "Enviar sobre texto selecionado" : "Send about selected text"),
          h.p.attr("role", "status").children(
            model.feedbackStatus === "success"
              ? ptLocale
                ? "Obrigado pelo feedback!"
                : "Thank you for your feedback!"
              : model.feedbackStatus === "error"
                ? ptLocale
                  ? "Não foi possível enviar. Tente novamente."
                  : "Could not send feedback. Please try again."
                : model.feedbackStatus === "sending"
                  ? ptLocale
                    ? "Enviando…"
                    : "Sending…"
                  : "",
          ),
        ),
    ),
  );
};

const overlayView = (h: Html.H<AppMessage>, model: typeof Model.Type, text: typeof en) => {
  if (!model.overlayOpen) return null;
  const locale = localeOf(model.route);
  const modal = model.overlayKind === "search";
  const currentRoute = currentRouteOf(model.route);
  return h.el("dialog").attr("open", "").attr("class", cx(overlay.root)).children(
    h.div.on("click", AppMessage.OverlayCloseRequested()).attr("class", cx(overlay.backdrop,)),
    h.div.attr("class", cx(overlay.panel,modal ? overlay.modal : overlay.sheet)).children(
      h.div.attr("class", cx(overlay.head)).children(
        h.h2.attr("class", cx(overlay.title)).children(
          { menu: text.menu, search: text.footer_search }[model.overlayKind],
        ),
        h.button
            .attr("aria-label", text.overlay_close)
            .attr("data-overlay-focus", model.overlayKind === "menu" ? "" : undefined)
            .on("click", AppMessage.OverlayCloseRequested()).attr("class", cx(overlay.close,)).children("✕"),
      ),
      h.div.attr("class", cx(overlay.body)).children(
        h.div
          .attr("hidden", model.overlayKind !== "menu" ? "" : undefined)
          .children(
            h.div.attr("class", cx(overlay.stack)).children(
              h.ul.attr("class", cx(overlay.links)).children(
                [
                  [text.nav_docs, pagePath(locale, "docs")],
                  ["Blog", pagePath(locale, "blog")],
                  ["Changelog", pagePath(locale, "changelog")],
                  ["GitHub", "https://github.com/Licitei/signature-kit"],
                ].map(([label, href]) =>
                  h.li.children(
                    h.a
                        .attr("href", href ?? "")
                        .on("click", AppMessage.OverlayCloseRequested()).attr("class", cx(overlay.link,)).children(label ?? ""),
                  ),
                ),
              ),
              model.route._tag === "Docs"
                ? docsNavigation(locale).map((group) =>
                    h.div.children(
                      h.p.attr("class", cx(overlay.group)).children(group.title),
                      h.ul.attr("class", cx(overlay.links)).children(
                        group.links.map((link) =>
                          h.li.children(
                            h.a
                                .attr("href", link.href)
                                .attr("aria-current", link.href === currentRoute ? "page" : undefined).attr("class", cx(overlay.link,)).children(link.title),
                          ),
                        ),
                      ),
                    ),
                  )
                : null,
            ),
          ),
        h.div
          .attr("hidden", model.overlayKind !== "search" ? "" : undefined)
          .children(
            h.form
              .attr("method", "get")
              .attr("action", pagePath(locale, "search"))
              .attr("role", "search")
              .children(
                h.input
                    .attr("id", "overlay-search")
                    .attr("name", "q")
                    .attr("type", "text")
                    .attr("maxlength", "200")
                    .attr("aria-label", text.footer_search)
                    .attr("placeholder", text.search_placeholder)
                    .attr("enterkeyhint", "search")
                    .attr("data-overlay-focus", "")
                    .value(model.query)
                    .on("input", ({ value }) => AppMessage.QueryChanged({ value })).attr("class", cx("ph-no-capture",overlay.search,)),
                model.query.trim() === ""
                  ? h.p.attr("class", cx(overlay.hint)).children(text.search_hint)
                  : h.ul.children(
                      searchDocs(locale, model.query)
                        .slice(0, 8)
                        .map((result) =>
                          h.li.children(
                            h.a.attr("href", result.href).attr("class", cx(overlay.result)).children(
                              h.span.children(
                                result.title,
                                ...(result.heading !== "" ? [` — ${result.heading}`] : []),
                              ),
                              h.span.attr("class", cx(overlay.excerpt)).children(result.excerpt),
                            ),
                          ),
                        ),
                    ),
              ),
          ),
      ),
    ),
  );
};

export const feedbackSelectionInit = () => installFeedbackSelection(document);
