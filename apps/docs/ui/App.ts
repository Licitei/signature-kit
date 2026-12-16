import { Command, Component, Head, Mount, Router, UiSchema } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead, HtmlSubscription } from "effect/ui/html";
import * as stylex from "@stylexjs/stylex";
import { Duration, Effect, Option, Schema, Stream } from "effect";
import type { Scope } from "effect";
import { Banner } from "./fluid/components/banner";
import { Button } from "./fluid/components/button";
import { CommandDialog } from "./fluid/components/command-menu/dialog";
import { Dialog } from "./fluid/components/dialog";
import { Dropdown } from "./fluid/components/dropdown";
import { Textarea } from "./fluid/components/textarea";
import { MermaidIds } from "./mermaid";
import { Tooltip } from "./fluid/components/tooltip";
import { FluidHover } from "./hover";
import { articles, blogTags, articleCrop, resolveArticle, tagSlug } from "./articles";
import type { ArticleSection } from "./articles";
import { groupReleases, releaseView } from "./changelog";
import { contentView, docsNavigation, resolveContent } from "./content";
import { submitFeedbackEffect, submitTextFeedbackEffect } from "./feedback";
import { searchDocs } from "./search";
import {
  CopyHome,
  ExpireHomeCopy,
  HomeCopyRequest,
  autoSignSection,
  brandMark,
  githubLink,
  homeView,
  installPill,
  signFreeCta,
  signFreePath,
} from "./home";
import { HomeDemo } from "./home-demo";
import { brand, groupIcon, icon } from "./icons";
import type { IconName } from "./icons";
import { mobileMenuView, navMenuView } from "./navbar";
import { pdfCorePath, pdfCoreTitle, pdfCoreView } from "./pdf-core-page";
import { AppRoute, homePath, pagePath } from "./routes";
import { siteOrigin } from "./site-origin";
import { cx } from "./styles";
import { ApplyTheme, LoadTheme, Theme } from "./theme";
import { FaqIndex, toolLanding, toolPageAt, toolPages } from "./tool-pages";
import { toolWidget } from "./tool-view";
import { overlay as overlayStyles } from "./styles/overlay";
import { prose } from "./styles/prose";
import { shell } from "./styles/shell";
import { tokens } from "./styles/tokens.stylex";

const SignerPanel = Component.lazy("SignerPanel", () =>
  import("./signer/component").then((module) => module.Signer),
);

const lazyFallback = <Msg>(h: Html.H<Msg>, result: { readonly _tag: "Initial" | "Failure" }) =>
  h.div
    .attr("aria-busy", result._tag === "Initial" ? "true" : "false")
    .children(
      result._tag === "Failure"
        ? "Não foi possível carregar a ferramenta. Recarregue a página."
        : null,
    );

export const OverlayKind = Schema.Literals(["signer", "menu", "search"]);
export type OverlayKind = typeof OverlayKind.Type;

export const PageCopyMode = Schema.Literals(["markdown", "prompt"]);
export type PageCopyMode = typeof PageCopyMode.Type;

export const PageMenuItem = Schema.Literals([
  "markdown",
  "view",
  "chatgpt",
  "claude",
  "perplexity",
  "llms",
]);
export type PageMenuItem = typeof PageMenuItem.Type;

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  ToggledTheme: {},
  ThemeLoaded: { theme: Theme },
  PickedLink: { href: Schema.String },
  Navigated: {},
  RequestedOverlay: { kind: OverlayKind },
  ClosedOverlay: {},
  ChangedQuery: { value: Schema.String },
  SubmittedSearch: {},
  SelectedSearchResult: { value: Schema.String },
  RequestedHomeCopy: {},
  FinishedHomeCopy: { request: HomeCopyRequest, ok: Schema.Boolean },
  ExpiredHomeCopy: { request: HomeCopyRequest },
  ToggledFaq: { index: FaqIndex, open: Schema.Boolean },
  SubmittedFeedback: { opinion: Schema.Literals(["good", "bad"]) },
  SubmittedTextFeedback: {},
  FinishedFeedback: { ok: Schema.Boolean },
  ChangedHomeDrag: { over: Schema.Boolean },
  DroppedHomeFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  MovedToc: { id: Schema.String },
  RequestedPageMarkdown: { mode: PageCopyMode },
  CopiedPageMarkdown: { ok: Schema.Boolean, mode: PageCopyMode },
  OpenedPageTarget: {},
  SelectedPageMenu: { item: PageMenuItem },
  ExpiredToast: { request: Schema.Int },
});
export type AppMessage = typeof AppMessage.Type;

const FeedbackStatus = Schema.Literals(["idle", "sending", "success", "error"]);

const Model = Schema.Struct({
  route: AppRoute,
  theme: Theme,
  overlayOpen: Schema.Boolean,
  overlayKind: OverlayKind,
  query: Schema.String,
  searchGeneration: Schema.Int,
  feedbackStatus: FeedbackStatus,
  homeCopied: Schema.Boolean,
  homeCopyRequest: HomeCopyRequest,
  toastVisible: Schema.Boolean,
  toastOk: Schema.Boolean,
  toastText: Schema.String,
  toastRequest: Schema.Int,
  openFaq: Schema.NullOr(FaqIndex),
  droppedPdfs: Schema.Array(Schema.instanceOf(File)),
  signerDrop: Schema.Int,
  homeDragOver: Schema.Boolean,
  tocActive: Schema.String,
});
type Model = typeof Model.Type;
type AppInput = View.Input<AppMessage, Scope.Scope | MermaidIds>;

const pageMarkdownDeadline = Duration.seconds(15);

const CopyPageMarkdown = Command.make(
  "CopyPageMarkdown",
  { args: { path: Schema.String, mode: PageCopyMode } },
  ({ path, mode }) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(`${path}.md`, { signal });
        return response.ok ? response.text() : Promise.reject(new Error(String(response.status)));
      },
      catch: () => "unavailable" as const,
    }).pipe(
      Effect.timeoutOrElse({
        duration: pageMarkdownDeadline,
        orElse: () => Effect.fail("unavailable" as const),
      }),
      Effect.flatMap((markdown) =>
        Effect.tryPromise({
          try: () =>
            navigator.clipboard.writeText(
              mode === "markdown"
                ? markdown
                : [
                    "Você vai me ajudar a usar o SignatureKit, biblioteca open source de assinatura digital com certificado A1 em TypeScript.",
                    `Use a página da documentação abaixo como referência. Para outras páginas, consulte ${siteOrigin}/llms.txt.`,
                    `<pagina url="${siteOrigin}${path}">`,
                    markdown,
                    "</pagina>",
                    "Minha pergunta: ",
                  ].join("\n\n"),
            ),
          catch: () => "clipboardDenied" as const,
        }),
      ),
      Effect.match({
        onFailure: () => AppMessage.CopiedPageMarkdown({ ok: false, mode }),
        onSuccess: () => AppMessage.CopiedPageMarkdown({ ok: true, mode }),
      }),
    ),
);

const OpenPageTarget = Command.make(
  "OpenPageTarget",
  { args: { url: Schema.String, external: Schema.Boolean } },
  ({ url, external }) =>
    Effect.sync(() => {
      if (external) window.open(url, "_blank", "noopener,noreferrer");
      else window.location.assign(url);
      return AppMessage.OpenedPageTarget();
    }),
);

const SubmitFeedbackCommand = Command.make(
  "SubmitFeedback",
  { args: { route: Schema.String, opinion: Schema.Literals(["good", "bad"]) } },
  ({ route, opinion }) =>
    submitFeedbackEffect(route, opinion).pipe(
      Effect.map((ok) => AppMessage.FinishedFeedback({ ok })),
      Effect.catchDefect(() => Effect.succeed(AppMessage.FinishedFeedback({ ok: false }))),
    ),
);

const SubmitTextFeedbackCommand = Command.make(
  "SubmitTextFeedback",
  { args: { route: Schema.String } },
  ({ route }) =>
    submitTextFeedbackEffect(route).pipe(
      Effect.map((ok) => AppMessage.FinishedFeedback({ ok })),
      Effect.catchDefect(() => Effect.succeed(AppMessage.FinishedFeedback({ ok: false }))),
    ),
);

const followLink = (href: string) => {
  const external = /^https?:/.test(href);
  const route = external ? Option.none() : AppRoute.parse(href);
  return Option.isSome(route)
    ? Router.push(AppRoute, route.value).pipe(Command.map(() => AppMessage.Navigated()))
    : OpenPageTarget.make({ url: href, external });
};

const ExpireToast = Command.make("ExpireToast", { args: { request: Schema.Int } }, ({ request }) =>
  Effect.sleep("1800 millis").pipe(Effect.as(AppMessage.ExpiredToast({ request }))),
);

const activeTocId = () =>
  Array.from(document.querySelectorAll<HTMLAnchorElement>("[data-toc] a")).reduce(
    (current, link) => {
      const id = decodeURIComponent(link.hash.slice(1));
      const heading = document.getElementById(id);
      return heading !== null && heading.getBoundingClientRect().top <= 128 ? id : current;
    },
    "",
  );

const TocSpyMount = Mount.makeStream("TocSpyMount", { args: {} }, (node: HTMLElement) =>
  Stream.fromEventListener<Event>(node.ownerDocument, "scroll", {
    capture: true,
    passive: true,
  }).pipe(
    Stream.map(() => activeTocId()),
    Stream.changes,
  ),
);

const searchStyles = stylex.create({
  row: {
    display: "grid",
    gap: "2px",
    padding: "10px 12px",
    borderRadius: "10px",
    position: "relative",
    zIndex: 1,
    color: tokens.fg,
    textDecoration: "none",
    ":focus-visible": {
      outline: "none",
      boxShadow: `inset 0 0 0 1px ${tokens.teal}`,
    },
  },
  section: {
    color: tokens.teal,
    fontFamily: tokens.mono,
    fontSize: "0.75rem",
    lineHeight: 1.5,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  title: {
    fontSize: "0.9375rem",
    fontWeight: 500,
    lineHeight: 1.4,
    letterSpacing: "-0.01em",
  },
  excerpt: {
    color: tokens.muted,
    fontSize: "0.875rem",
    lineHeight: 1.5,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  mark: {
    borderRadius: "3px",
    backgroundColor: tokens.accentSoft,
    color: tokens.fg,
  },
  hit: {
    display: "grid",
    gap: "2px",
    minWidth: 0,
  },
  themeToggle: {
    display: "inline-grid",
    placeItems: "center",
    width: "34px",
    height: "34px",
    borderWidth: 0,
    borderRadius: "999px",
    backgroundColor: { default: "transparent", ":hover": tokens.hover },
    color: "inherit",
    opacity: 0.82,
    cursor: "pointer",
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
});

const normalizeText = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();

type MarkSegment = { text: string; hit: boolean };

const nextTermMatch = (folded: string, terms: ReadonlyArray<string>, cursor: number) =>
  terms.reduce<{ index: number; length: number } | undefined>((best, term) => {
    const index = folded.indexOf(term, cursor);
    return index >= 0 && (best === undefined || index < best.index)
      ? { index, length: term.length }
      : best;
  }, undefined);

const segmentsFrom = (
  text: string,
  folded: string,
  terms: ReadonlyArray<string>,
  cursor: number,
): Array<MarkSegment> => {
  const match = nextTermMatch(folded, terms, cursor);
  if (match === undefined) {
    return cursor < text.length ? [{ text: text.slice(cursor), hit: false }] : [];
  }
  const end = match.index + match.length;
  return [
    ...(match.index > cursor ? [{ text: text.slice(cursor, match.index), hit: false }] : []),
    { text: text.slice(match.index, end), hit: true },
    ...segmentsFrom(text, folded, terms, end),
  ];
};

const markSegments = (text: string, query: string): Array<MarkSegment> => {
  const folded = normalizeText(text);
  const terms = normalizeText(query)
    .trim()
    .split(/\s+/)
    .filter((term) => term.length > 1);
  if (folded.length !== text.length || terms.length === 0) return [{ text, hit: false }];
  return segmentsFrom(text, folded, terms, 0);
};

const marked = (
  h: Html.H<AppMessage>,
  text: string,
  query: string,
): ReadonlyArray<View.Input<AppMessage>> =>
  markSegments(text, query).map((segment) =>
    segment.hit ? h.mark.attr("class", cx(searchStyles.mark)).children(segment.text) : segment.text,
  );

const searchResultView = (
  h: Html.H<AppMessage>,
  result: { title: string; heading: string; excerpt: string; href: string },
  query: string,
): View.Input<AppMessage> =>
  h.a
    .attr("class", cx(searchStyles.row))
    .attr("href", result.href)
    .children(
      h.span
        .attr("class", cx(searchStyles.section))
        .children(result.heading === "" ? "Página" : result.title),
      h.span
        .attr("class", cx(searchStyles.title))
        .children(...marked(h, result.heading === "" ? result.title : result.heading, query)),
      ...(result.excerpt === ""
        ? []
        : [
            h.span
              .attr("class", cx(searchStyles.excerpt))
              .children(...marked(h, result.excerpt, query)),
          ]),
    );

const searchResultsOf = (query: string) => searchDocs(query);

const searchValue = (result: { href: string; heading: string }, index: number) =>
  `${index}:${result.href}#${result.heading}`;

const routeSearchQuery = (route: AppRoute): string =>
  route._tag === "Search" ? (route.search.q ?? "") : "";

const routePath = (route: AppRoute): string => AppRoute.printPath(route);

const themeIcon = (h: Html.H<AppMessage>, theme: Theme): View.Input<AppMessage> =>
  theme === "light"
    ? h
        .el("svg")
        .attr("viewBox", "0 0 24 24")
        .attr("aria-hidden", "true")
        .attr("width", "18")
        .attr("height", "18")
        .attr("fill", "none")
        .attr("stroke", "currentColor")
        .attr("stroke-width", "1.8")
        .attr("stroke-linecap", "round")
        .children(
          h.el("circle").attr("cx", "12").attr("cy", "12").attr("r", "4"),
          h
            .el("path")
            .attr(
              "d",
              "M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4",
            ),
        )
    : h
        .el("svg")
        .attr("viewBox", "0 0 24 24")
        .attr("aria-hidden", "true")
        .attr("width", "18")
        .attr("height", "18")
        .attr("fill", "none")
        .attr("stroke", "currentColor")
        .attr("stroke-width", "1.8")
        .attr("stroke-linecap", "round")
        .attr("stroke-linejoin", "round")
        .children(h.el("path").attr("d", "M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"));

const pagePromptUrl = (target: string, path: string) =>
  `${target}${encodeURIComponent(
    `Leia ${siteOrigin}${path}.md e me ajude a usar o SignatureKit. Para outras páginas, use ${siteOrigin}/llms.txt.`,
  )}`;

const footerColumns = [
  {
    title: "Ferramentas",
    links: toolPages.map((page) => ({ label: page.nav.label, href: `/${page.path}` })),
  },
  {
    title: "Recursos",
    links: [
      { label: "Documentação", href: pagePath("docs") },
      { label: "pdf-core", href: pdfCorePath },
      { label: "Blog", href: pagePath("blog") },
      { label: "Changelog", href: pagePath("changelog") },
      { label: "GitHub", href: "https://github.com/Licitei/signature-kit" },
    ],
  },
  {
    title: "Projeto",
    links: [
      { label: "Licitei", href: "https://licitei.com.br" },
      {
        label: "Licença MIT",
        href: "https://github.com/Licitei/signature-kit/blob/main/LICENSE",
      },
      { label: "Créditos das imagens", href: "/landing/CREDITS.md" },
    ],
  },
];

const footerView = (h: Html.H<AppMessage>, currentRoute: string, homeCopied: boolean): AppInput =>
  h.footer
    .attr("class", cx("footer", shell.footer))
    .attr("id", "site-footer")
    .children(
      h.div.attr("class", cx(shell.footerGrid)).children(
        h.div.attr("class", cx(shell.footerBrand)).children(
          h.a
            .attr("class", cx(shell.brand))
            .attr("href", homePath())
            .children(brandMark(h), "SignatureKit"),
          h.p
            .attr("class", cx(shell.footerTag))
            .children("No checkout do SignatureKit 2.0, instale as dependências do projeto."),
          installPill(h, {
            copied: homeCopied,
            onCopy: AppMessage.RequestedHomeCopy(),
          }),
          h.p.attr("class", cx(shell.footerMeta)).children(
            "© 2026 · Um projeto open source da",
            h.a
              .attr("class", cx(shell.footerLicitei))
              .attr("href", "https://licitei.com.br")
              .children(
                h.img
                  .attr("src", "/landing/licitei.webp")
                  .attr("alt", "Licitei")
                  .attr("height", "13")
                  .attr("width", "59")
                  .attr("class", cx(shell.footerLiciteiLogo)),
              ),
          ),
          h.p
            .attr("class", cx(shell.footerCredits))
            .children(
              "Fotos: Maria Eduarda Trajano Mangueira de Melo e Edison Aquiles, ",
              h.a
                .attr("class", cx(shell.footerCreditsLink))
                .attr("href", "https://creativecommons.org/licenses/by-sa/4.0/deed.pt-br")
                .children("CC BY-SA 4.0"),
              ", modificadas.",
            ),
        ),
        ...footerColumns.map((column) =>
          h.nav
            .key(`footer-${column.title}`)
            .attr("class", cx(shell.footerNav))
            .attr("aria-label", column.title)
            .attr("style", "--hover: rgba(255, 255, 255, 0.1)")
            .onMount(FluidHover({ items: "a" }))
            .children(
              h.h2.attr("class", cx(shell.footerTitle)).children(column.title),
              ...column.links.map((link) =>
                h.a
                  .key(link.href)
                  .attr("class", cx(shell.footerLink))
                  .attr("href", link.href)
                  .attr("aria-current", link.href === currentRoute ? "page" : undefined)
                  .children(link.label),
              ),
            ),
        ),
      ),
    );

const docsNavView = (h: Html.H<AppMessage>, currentRoute: string): View.Input<AppMessage> =>
  h.div.attr("class", cx("docs-navigation", prose.navigation)).children(
    ...docsNavigation().map((group, index) =>
      h.nav
        .key(`docs-${index}`)
        .attr("aria-label", group.title)
        .children(
          h.h2
            .attr("class", cx(prose.navTitle, index === 0 && prose.navTitleFirst))
            .children(icon(h, groupIcon(group.title)), group.title),
          h.ul
            .attr("class", cx(prose.navList))
            .onMount(FluidHover({ items: "a" }))
            .children(
              ...group.links.map((link) =>
                h.li.key(link.href).children(
                  h.a
                    .attr("class", cx(prose.navLink, link.href === currentRoute && prose.navLinkOn))
                    .attr("href", link.href)
                    .attr("aria-current", link.href === currentRoute ? "page" : undefined)
                    .children(link.title),
                ),
              ),
            ),
        ),
    ),
  );

const formatDate = (value: string) =>
  new Date(value).toLocaleDateString("pt-BR", {
    day: "2-digit",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

interface Derived {
  readonly path: string;
  readonly home: boolean;
  readonly docs: boolean;
  readonly docsSlug: string;
  readonly search: boolean;
  readonly engine: boolean;
  readonly tagRoute: boolean;
  readonly tagSlugParam: string | undefined;
  readonly section: ArticleSection | undefined;
  readonly articleSlug: string | undefined;
  readonly toolPath: string | undefined;
}

const derive = (route: AppRoute): Derived => {
  const path = routePath(route);
  const toolRoute =
    route._tag === "SignFree" ||
    route._tag === "BatchTool" ||
    route._tag === "RubricTool" ||
    route._tag === "VerifyTool" ||
    route._tag === "CertificateTool" ||
    route._tag === "CompressTool" ||
    route._tag === "SplitTool" ||
    route._tag === "MergeTool" ||
    route._tag === "OrganizeTool" ||
    route._tag === "MarkdownTool" ||
    route._tag === "LetterheadTool" ||
    route._tag === "BadgeTool" ||
    route._tag === "ImagesTool";
  return {
    path,
    home: route._tag === "Home",
    docs: route._tag === "Docs" || route._tag === "DocsPage",
    docsSlug: route._tag === "Docs" ? "" : route._tag === "DocsPage" ? route.params["*"] : "",
    search: route._tag === "Search",
    engine: route._tag === "PdfCore",
    tagRoute: route._tag === "BlogTags" || route._tag === "BlogTag",
    tagSlugParam: route._tag === "BlogTag" ? route.params.slug : undefined,
    section:
      route._tag === "Blog" || route._tag === "BlogArticle"
        ? "blog"
        : route._tag === "Changelog" || route._tag === "ChangelogEntry"
          ? "changelog"
          : undefined,
    articleSlug:
      route._tag === "BlogArticle" || route._tag === "ChangelogEntry"
        ? route.params.slug
        : undefined,
    toolPath: toolRoute ? path : undefined,
  };
};

const routeTitle = (derived: Derived): string => {
  const toolPage = derived.toolPath === undefined ? undefined : toolPageAt(derived.toolPath);
  if (derived.tagRoute) {
    const tag =
      derived.tagSlugParam === undefined
        ? undefined
        : blogTags().find((entry) => entry.slug === derived.tagSlugParam);
    return `${tag?.tag ?? "Tags do blog"} | SignatureKit`;
  }
  if (toolPage !== undefined) return `${toolPage.title} | SignatureKit`;
  if (derived.engine) return `${pdfCoreTitle} | SignatureKit`;
  if (derived.search) return "Buscar na documentação | SignatureKit";
  if (derived.section !== undefined && derived.articleSlug !== undefined) {
    const article = resolveArticle(derived.section, derived.articleSlug);
    if (article !== undefined) return `${article.title} | SignatureKit`;
  }
  if (derived.section === "blog") return "Blog | SignatureKit";
  if (derived.section === "changelog") return "Changelog | SignatureKit";
  if (derived.docs) {
    const content = resolveContent("docs", derived.docsSlug);
    if (content !== undefined) return `${content.title} | SignatureKit`;
  }
  return "Assinatura digital com certificado A1 em TypeScript | SignatureKit";
};

const AppDef = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Model,
  message: AppMessage,
});

const feedbackSection = (h: Html.H<AppMessage>, model: Model): View.Input<AppMessage> =>
  h.section
    .attr("class", cx("ph-no-capture", prose.feedback))
    .attr("data-analytics-sensitive", "true")
    .children(
      h.div.attr("class", cx(prose.feedbackHead)).children(
        h.h2.attr("class", cx(prose.feedbackTitle)).children("Esta página ajudou?"),
        h.div.attr("class", cx(prose.feedbackActions)).children(
          ...(
            [
              ["good", "Sim", "thumbsUp"],
              ["bad", "Não", "thumbsDown"],
            ] satisfies ReadonlyArray<readonly ["good" | "bad", string, IconName]>
          ).map(([opinion, label, glyph]) =>
            h.span.key(opinion).children(
              Button(h, {
                children: label,
                leadingIcon: icon(h, glyph),
                variant: "secondary",
                size: "compact",
                disabled: model.feedbackStatus === "sending",
                onPress: AppMessage.SubmittedFeedback({ opinion }),
              }),
            ),
          ),
        ),
      ),
      Textarea(h, {
        id: "feedback-message",
        rows: 3,
        maxLength: 2000,
        placeholder: "Faltou algo ou encontrou um erro? Conte para nós.",
        ariaLabel: "Comentário",
      }).attr("data-feedback-message", ""),
      h.div.attr("class", cx(prose.feedbackFoot)).children(
        h.div.attr("class", cx(prose.feedbackStatus)).children(
          Banner(h, {
            key: "feedback-status",
            props: {
              id: "feedback-status",
              open: model.feedbackStatus !== "idle",
              appear: true,
              title:
                model.feedbackStatus === "success"
                  ? "Obrigado pelo feedback!"
                  : model.feedbackStatus === "error"
                    ? "Não foi possível enviar. Tente novamente."
                    : "Enviando…",
              status:
                model.feedbackStatus === "success"
                  ? "success"
                  : model.feedbackStatus === "error"
                    ? "error"
                    : "info",
              role: "status",
              size: "compact",
              actions: false,
            },
          }),
        ),
        Button(h, {
          children: "Enviar comentário",
          variant: "primary",
          size: "compact",
          disabled: model.feedbackStatus === "sending",
          onPress: AppMessage.SubmittedTextFeedback(),
        }),
      ),
    );

const AppView = AppDef.make({
  init: ($) => ({
    route: $.props.route,
    theme: "light",
    overlayOpen: false,
    overlayKind: "menu",
    query: routeSearchQuery($.props.route),
    searchGeneration: 0,
    feedbackStatus: "idle",
    homeCopied: false,
    homeCopyRequest: 0,
    toastVisible: false,
    toastOk: true,
    toastText: "",
    toastRequest: 0,
    openFaq: null,
    droppedPdfs: [],
    signerDrop: 0,
    homeDragOver: false,
    tocActive: "",
  }),

  update: {
    ChangedRoute: ($, { route }) =>
      $.evolve({
        route,
        overlayOpen: false,
        tocActive: "",
        feedbackStatus: "idle",
        openFaq: null,
        query: routeSearchQuery(route),
      }),

    ToggledTheme: ($) =>
      $.evolve({ theme: (theme) => (theme === "light" ? "dark" : "light") }).run(
        ApplyTheme.make({ theme: $.model.theme === "light" ? "dark" : "light" }),
      ),

    ThemeLoaded: ($, { theme }) => $.evolve({ theme }),

    PickedLink: ($, { href }) => $.evolve({ overlayOpen: false }).run(followLink(href)),

    Navigated: ($) => $,

    RequestedOverlay: ($, { kind }) =>
      $.evolve({
        overlayOpen: true,
        overlayKind: kind,
        searchGeneration: (generation) =>
          kind === "search" && !($.model.overlayOpen && $.model.overlayKind === "search")
            ? generation + 1
            : generation,
      }),

    ClosedOverlay: ($) => $.evolve({ overlayOpen: false }),

    ChangedQuery: ($, { value }) => $.evolve({ query: value.slice(0, 200) }),

    SubmittedSearch: ($) => $,

    SelectedSearchResult: ($, { value }) => {
      const result = searchResultsOf($.model.query).find(
        (entry, index) => searchValue(entry, index) === value,
      );
      return result === undefined
        ? $
        : $.evolve({ overlayOpen: false }).run(followLink(result.href));
    },

    RequestedHomeCopy: ($) =>
      $.evolve({ homeCopied: false, homeCopyRequest: (request) => request + 1 }).run(
        CopyHome.make({ request: $.model.homeCopyRequest + 1 }).pipe(
          Command.map((finished) =>
            AppMessage.FinishedHomeCopy({ request: finished.request, ok: finished.ok }),
          ),
        ),
      ),

    FinishedHomeCopy: ($, { ok, request }) => {
      if (request !== $.model.homeCopyRequest) return $;
      const toastRequest = $.model.toastRequest + 1;
      return $.evolve({
        homeCopied: ok,
        toastVisible: true,
        toastOk: ok,
        toastText: ok ? "Comando copiado." : "Não foi possível copiar.",
        toastRequest,
      }).run(
        ExpireHomeCopy.make({ request }).pipe(
          Command.map((expired) => AppMessage.ExpiredHomeCopy({ request: expired.request })),
        ),
        ExpireToast.make({ request: toastRequest }),
      );
    },

    ExpiredHomeCopy: ($, { request }) =>
      request === $.model.homeCopyRequest ? $.evolve({ homeCopied: false }) : $,

    ToggledFaq: ($, { index, open }) =>
      $.evolve({
        openFaq: (current) => (open ? index : current === index ? null : current),
      }),

    SubmittedFeedback: ($, { opinion }) =>
      $.evolve({ feedbackStatus: "sending" }).run(
        SubmitFeedbackCommand.make({ route: routePath($.model.route), opinion }),
      ),

    SubmittedTextFeedback: ($) =>
      $.evolve({ feedbackStatus: "sending" }).run(
        SubmitTextFeedbackCommand.make({ route: routePath($.model.route) }),
      ),

    FinishedFeedback: ($, { ok }) => $.evolve({ feedbackStatus: ok ? "success" : "error" }),

    ChangedHomeDrag: ($, { over }) => $.evolve({ homeDragOver: over }),

    DroppedHomeFiles: ($, { files }) =>
      $.evolve({
        homeDragOver: false,
        overlayOpen: true,
        overlayKind: "signer",
        droppedPdfs: files,
        signerDrop: (drop) => drop + 1,
      }),

    MovedToc: ($, { id }) => $.evolve({ tocActive: id }),

    RequestedPageMarkdown: ($, { mode }) =>
      $.run(CopyPageMarkdown.make({ path: routePath($.model.route), mode })),

    CopiedPageMarkdown: ($, { ok, mode }) => {
      const toastRequest = $.model.toastRequest + 1;
      return $.evolve({
        toastVisible: true,
        toastOk: ok,
        toastText: !ok
          ? "Não foi possível copiar."
          : mode === "prompt"
            ? "Prompt copiado. Cole no seu agente."
            : "Markdown da página copiado.",
        toastRequest,
      }).run(ExpireToast.make({ request: toastRequest }));
    },

    OpenedPageTarget: ($) => $,

    SelectedPageMenu: ($, { item }) => {
      const path = routePath($.model.route);
      const closed = $;
      if (item === "markdown") return closed.run(CopyPageMarkdown.make({ path, mode: "markdown" }));
      const targets: Record<
        Exclude<PageMenuItem, "markdown">,
        { url: string; external: boolean }
      > = {
        view: { url: `${path}.md`, external: false },
        llms: { url: "/llms.txt", external: false },
        chatgpt: { url: pagePromptUrl("https://chatgpt.com/?q=", path), external: true },
        claude: { url: pagePromptUrl("https://claude.ai/new?q=", path), external: true },
        perplexity: {
          url: pagePromptUrl("https://www.perplexity.ai/search?q=", path),
          external: true,
        },
      };
      return closed.run(OpenPageTarget.make(targets[item]));
    },

    ExpiredToast: ($, { request }) =>
      request === $.model.toastRequest ? $.evolve({ toastVisible: false }) : $,
  },

  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
    HtmlSubscription.shortcuts([
      {
        key: "k",
        mod: true,
        whileTyping: true,
        message: AppMessage.RequestedOverlay({ kind: "search" }),
      },
    ]),
  ],

  head: ({ model }) => {
    const derived = derive(model.route);
    return [
      Head.title(routeTitle(derived)),
      HtmlHead.lang("pt-BR"),
      HtmlHead.link({ rel: "canonical", href: `${siteOrigin}${derived.path}` }),
    ];
  },

  view: (h, model) => {
    const derived = derive(model.route);
    const toolPage = derived.toolPath === undefined ? undefined : toolPageAt(derived.toolPath);
    const signing = toolPage !== undefined;
    const docsContent = derived.docs ? resolveContent("docs", derived.docsSlug) : undefined;
    const tag =
      derived.tagSlugParam === undefined
        ? undefined
        : blogTags().find((entry) => entry.slug === derived.tagSlugParam);
    const article =
      derived.section !== undefined && derived.articleSlug !== undefined
        ? resolveArticle(derived.section, derived.articleSlug)
        : undefined;
    const overlayHeader =
      derived.home ||
      (toolPage !== undefined
        ? toolPage.tone === "dark"
        : derived.docs
          ? docsContent !== undefined
          : true);
    const docsGroup = derived.docs
      ? docsNavigation().find((group) => group.links.some((link) => link.href === derived.path))
          ?.title
      : undefined;
    const toc = docsContent?.toc ?? [];
    const results = searchResultsOf(model.query);

    const signerPanel = (preset?: "lote" | "rubrica") =>
      SignerPanel(h, {
        key: preset ?? "rapida",
        props: { preset: preset ?? "rapida", files: [] },
        fallback: (result) => lazyFallback(h, result),
      });

    const pageMenuLabel: Record<
      PageMenuItem,
      { title: string; hint: string; glyph: View.Content<AppMessage> }
    > = {
      markdown: {
        title: "Copiar Markdown",
        hint: "A página em Markdown puro",
        glyph: icon(h, "copy"),
      },
      view: { title: "Ver como Markdown", hint: "Abre o .md desta página", glyph: icon(h, "file") },
      chatgpt: {
        title: "Abrir no ChatGPT",
        hint: "Pergunte sobre esta página",
        glyph: brand(h, "openai"),
      },
      claude: {
        title: "Abrir no Claude",
        hint: "Pergunte sobre esta página",
        glyph: brand(h, "claude"),
      },
      perplexity: {
        title: "Abrir no Perplexity",
        hint: "Pesquise com esta página",
        glyph: brand(h, "perplexity"),
      },
      llms: {
        title: "llms.txt",
        hint: "Índice da documentação para agentes",
        glyph: icon(h, "terminal"),
      },
    };

    const pageMenuItems: ReadonlyArray<PageMenuItem> = [
      "markdown",
      "view",
      "chatgpt",
      "claude",
      "perplexity",
      "llms",
    ];

    const pageMenuItemOf = (value: string) => pageMenuItems.find((entry) => entry === value);

    const pageMenuGroup: Record<PageMenuItem, string> = {
      markdown: "page",
      view: "page",
      chatgpt: "ai",
      claude: "ai",
      perplexity: "ai",
      llms: "agents",
    };

    const pageActions = h.div.attr("class", cx(prose.pageActions)).children(
      h.button
        .attr("type", "button")
        .attr("class", cx(prose.pageAction, prose.pageActionMain))
        .on("click", AppMessage.RequestedPageMarkdown({ mode: "prompt" }))
        .children(icon(h, "sparkles"), "Copiar como prompt"),
      Dropdown(h, {
        key: "page-menu",
        props: {
          label: "Mais formas de usar esta página com IA",
          placement: "bottom-end",
          items: pageMenuItems.map((item) => ({
            value: item,
            label: pageMenuLabel[item].title,
            group: pageMenuGroup[item],
            groupLabel: pageMenuGroup[item] === "page" ? "Abrir com IA" : "",
          })),
        },
        menuWidth: 260,
        onPick: (value) => {
          const item = pageMenuItemOf(value);
          return item === undefined
            ? AppMessage.OpenedPageTarget()
            : AppMessage.SelectedPageMenu({ item });
        },
        itemIcon: (row) => {
          const item = pageMenuItemOf(row.value);
          return item === undefined ? undefined : pageMenuLabel[item].glyph;
        },
        trigger: (element) =>
          Tooltip(h, {
            element,
            props: { content: "Mais opções", side: "bottom" },
            trigger: (tooltipTrigger) =>
              tooltipTrigger
                .attr("type", "button")
                .attr("class", cx(prose.pageAction, prose.pageActionToggle))
                .attr("aria-label", "Mais formas de usar esta página com IA")
                .children(icon(h, "chevron")),
          }),
      }),
    );

    const banner = (input: {
      title: string;
      lead: string;
      crumbs: ReadonlyArray<{ label: string; href: string | undefined }>;
      meta?: string | undefined;
      narrow?: boolean;
      releases?: boolean;
      actions?: boolean;
      crop?: number;
      tags?: ReadonlyArray<string>;
    }): AppInput =>
      h.section
        .attr(
          "class",
          cx(
            prose.banner,
            input.crop === 1 && prose.bannerCrop1,
            input.crop === 2 && prose.bannerCrop2,
            input.crop === 3 && prose.bannerCrop3,
            input.crop === 4 && prose.bannerCrop4,
          ),
        )
        .children(
          h.div
            .attr(
              "class",
              cx(
                prose.bannerInner,
                input.narrow === true && prose.bannerNarrow,
                input.releases === true && prose.bannerReleases,
              ),
            )
            .children(
              ...(input.crumbs.length > 0 || input.meta !== undefined
                ? [
                    h.p
                      .attr("class", cx(prose.crumbs))
                      .children(
                        ...input.crumbs.flatMap((crumb, index) => [
                          ...(index > 0
                            ? [h.span.attr("class", cx(prose.crumbSep)).children("/")]
                            : []),
                          crumb.href !== undefined
                            ? h.a
                                .attr("class", cx(prose.crumbLink))
                                .attr("href", crumb.href)
                                .children(crumb.label)
                            : h.span.children(crumb.label),
                        ]),
                        ...(input.meta !== undefined
                          ? [
                              ...(input.crumbs.length > 0
                                ? [h.span.attr("class", cx(prose.crumbSep)).children("·")]
                                : []),
                              h.span.children(input.meta),
                            ]
                          : []),
                      ),
                  ]
                : []),
              h.h1.attr("class", cx(prose.bannerTitle)).children(input.title),
              ...(input.lead !== ""
                ? [h.p.attr("class", cx(prose.bannerLead)).children(input.lead)]
                : []),
              ...(input.actions === true ? [pageActions] : []),
              ...(input.tags !== undefined && input.tags.length > 0
                ? [
                    h.ul
                      .attr("class", cx(prose.bannerTags))
                      .attr("aria-label", "Assuntos")
                      .children(
                        ...input.tags.map((name) =>
                          h.li.key(name).children(
                            h.a
                              .attr("class", cx(prose.bannerTag))
                              .attr(
                                "href",
                                pagePath(`blog/tags/${encodeURIComponent(tagSlug(name))}`),
                              )
                              .children(`#${name}`),
                          ),
                        ),
                      ),
                  ]
                : []),
            ),
        );

    const toast = h.div.attr("class", cx(shell.toast)).children(
      Banner(h, {
        key: "site-toast",
        props: {
          id: "site-toast",
          open: model.toastVisible,
          title: model.toastText === "" ? " " : model.toastText,
          status: model.toastOk ? "success" : "error",
          role: "status",
          size: "compact",
          actions: false,
          className: "home-status",
        },
      }),
    );

    const searchPageForm = h.form
      .attr("method", "get")
      .attr("action", pagePath("search"))
      .attr("role", "search")
      .attr("class", cx(prose.searchForm))
      .on("submit", AppMessage.SubmittedSearch(), { preventDefault: "always" })
      .children(
        h.label.attr("class", cx(prose.searchField)).children(
          h.span.attr("class", cx(prose.srOnly)).children("Termos de busca"),
          h.span.attr("class", cx(prose.searchIcon)).children(icon(h, "search")),
          h.input
            .attr("id", "docs-search")
            .attr("name", "q")
            .attr("type", "search")
            .value(model.query)
            .on("input", ({ value }) => AppMessage.ChangedQuery({ value }))
            .attr("class", cx("ph-no-capture", prose.searchInput))
            .attr("placeholder", "Ex.: PAdES, certificado, XML")
            .attr("maxlength", "200"),
        ),
        h.button.attr("type", "submit").attr("class", cx(shell.primary)).children("Buscar"),
      );

    const searchResultsList = () =>
      model.query.trim() === ""
        ? h.p.attr("class", cx(prose.searchEmpty)).children("Digite um termo para buscar.")
        : results.length === 0
          ? h.p
              .attr("class", cx(prose.searchEmpty))
              .children(`Nenhum resultado para “${model.query.trim()}”. Tente outro termo.`)
          : h.ul
              .attr("class", cx(overlayStyles.links, "reveal-items"))
              .onMount(FluidHover({ items: "a" }))
              .children(
                ...results.map((result) =>
                  h.li
                    .key(`${result.href} ${result.heading}`)
                    .children(searchResultView(h, result, model.query)),
                ),
              );

    const mainContent: ReadonlyArray<AppInput> = derived.search
      ? [
          banner({
            title: "Buscar na documentação",
            narrow: true,
            lead: "Encontre guias, conceitos e referências da API.",
            crumbs: [{ label: "Docs", href: pagePath("docs") }],
          }),
          h.section
            .attr("class", cx("docs-content", prose.plain))
            .children(searchPageForm, searchResultsList()),
        ]
      : derived.tagRoute
        ? [
            banner({
              title: tag !== undefined ? tag.tag : "Tags do blog",
              narrow: true,
              lead: "Explore os artigos por assunto.",
              crumbs: [
                { label: "Blog", href: pagePath("blog") },
                ...(tag !== undefined ? [{ label: "Tags", href: pagePath("blog/tags") }] : []),
              ],
            }),
            h.section.attr("class", cx("docs-content", prose.plain)).children(
              h.ul.attr("class", cx(prose.articleList)).children(
                ...(tag !== undefined
                  ? tag.entries.map((entry) =>
                      h.li
                        .key(entry.href)
                        .attr("class", cx(prose.articleItem))
                        .children(
                          h.a
                            .attr("class", cx(prose.articleLink))
                            .attr("href", entry.href)
                            .children(entry.title),
                        ),
                    )
                  : blogTags().map((entry) =>
                      h.li
                        .key(entry.slug)
                        .attr("class", cx(prose.articleItem))
                        .children(
                          h.a
                            .attr("class", cx(prose.articleLink))
                            .attr("href", pagePath(`blog/tags/${encodeURIComponent(entry.slug)}`))
                            .children(entry.tag),
                        ),
                    )),
              ),
            ),
          ]
        : derived.engine
          ? [
              h.div
                .attr("class", cx("ph-no-capture", "reveal-landing"))
                .attr("data-analytics-sensitive", "true")
                .children(pdfCoreView(h, toolWidget(h, "pdfcore"))),
            ]
          : toolPage !== undefined
            ? [
                h.div
                  .attr("class", cx("ph-no-capture", "reveal-landing"))
                  .attr("data-analytics-sensitive", "true")
                  .children(
                    ...toolLanding(
                      h,
                      toolPage,
                      toolPage.kind === "signer"
                        ? signerPanel(toolPage.preset)
                        : toolWidget(h, toolPage.kind),
                      {
                        open: model.openFaq === null ? Option.none() : Option.some(model.openFaq),
                        toggle: (index, open) => AppMessage.ToggledFaq({ index, open }),
                      },
                    ),
                    ...(`/${toolPage.path}` === signFreePath
                      ? [autoSignSection(h, HomeDemo(h, { props: {} }))]
                      : []),
                    signFreeCta(h),
                  ),
              ]
            : derived.section === "changelog"
              ? [
                  banner({
                    title: article !== undefined ? article.title : "Changelog",
                    lead:
                      article !== undefined
                        ? ""
                        : "O que mudou em cada versão dos pacotes do SignatureKit.",
                    crumbs:
                      article !== undefined
                        ? [{ label: "Changelog", href: pagePath("changelog") }]
                        : [],
                    releases: true,
                  }),
                  h.div.attr("class", cx("docs-content", prose.releases)).children(
                    h.span.attr("class", cx(prose.releaseRail)).attr("aria-hidden", "true"),
                    ...groupReleases(
                      article !== undefined
                        ? [{ ...article, slug: derived.articleSlug ?? "", href: derived.path }]
                        : articles("changelog"),
                    ).map((release) =>
                      releaseView(h, {
                        release,
                        formatDate,
                        linkTitles: article === undefined,
                        body: (slug) =>
                          contentView(h, "changelog", slug, { skipLeadingHeading: true }),
                      }),
                    ),
                  ),
                ]
              : derived.section === "blog"
                ? article !== undefined
                  ? [
                      banner({
                        title: article.title,
                        lead: article.description ?? "",
                        crumbs: [{ label: "Blog", href: pagePath("blog") }],
                        meta: [
                          article.author ?? "",
                          article.date !== "" ? formatDate(article.date) : "",
                          `${article.readingMinutes} min de leitura`,
                        ]
                          .filter((part) => part !== "")
                          .join(" · "),
                        narrow: true,
                        crop: articleCrop(derived.articleSlug ?? ""),
                        tags: article.tags ?? [],
                      }),
                      h.article
                        .attr("class", cx(prose.post))
                        .children(
                          h.div
                            .attr("class", cx("docs-content", prose.postBody))
                            .children(contentView(h, "blog", derived.articleSlug ?? "")),
                        ),
                    ]
                  : [
                      banner({
                        title: "Blog",
                        lead: "Artigos e decisões de engenharia sobre assinatura digital no Brasil.",
                        crumbs: [],
                        narrow: true,
                      }),
                      h.section.attr("class", cx(prose.post)).children(
                        h.ul.attr("class", cx(prose.postList, "reveal-items")).children(
                          ...articles("blog").map((entry, index) =>
                            h.li.key(entry.href).children(
                              h.a
                                .attr(
                                  "class",
                                  cx(prose.postRow, index === 0 && prose.postRowFeatured),
                                )
                                .attr("href", entry.href)
                                .children(
                                  h.img
                                    .attr("src", `${entry.href}.webp`)
                                    .attr("alt", "")
                                    .attr("width", "1200")
                                    .attr("height", "630")
                                    .attr("loading", index === 0 ? "eager" : "lazy")
                                    .attr("decoding", "async")
                                    .attr("class", cx(prose.postThumb)),
                                  h.div
                                    .attr("class", cx(prose.postRowText))
                                    .children(
                                      h.p
                                        .attr("class", cx(prose.postMeta))
                                        .children(
                                          [
                                            entry.date !== "" ? formatDate(entry.date) : "",
                                            `${entry.readingMinutes} min de leitura`,
                                          ]
                                            .filter((part) => part !== "")
                                            .join(" · "),
                                        ),
                                      h.h2
                                        .attr(
                                          "class",
                                          cx(
                                            prose.postRowTitle,
                                            index === 0 && prose.postRowTitleFeatured,
                                          ),
                                        )
                                        .children(entry.title),
                                      ...(entry.description !== undefined &&
                                      entry.description !== ""
                                        ? [
                                            h.p
                                              .attr("class", cx(prose.postRowDescription))
                                              .children(entry.description),
                                          ]
                                        : []),
                                    ),
                                ),
                            ),
                          ),
                        ),
                      ),
                    ]
                : derived.docs && docsContent !== undefined
                  ? [
                      banner({
                        title: docsContent.title,
                        lead: docsContent.description ?? "",
                        actions: true,
                        crumbs: [
                          { label: "Docs", href: pagePath("docs") },
                          ...(docsGroup !== undefined && docsGroup !== "Docs"
                            ? [{ label: docsGroup, href: undefined }]
                            : []),
                        ],
                      }),
                      h.div.attr("class", cx("docs-layout", prose.layout)).children(
                        docsNavView(h, derived.path),
                        h.article
                          .attr("class", cx("docs-content", prose.content))
                          .children(
                            h.div
                              .attr("data-feedback-content", "")
                              .children(contentView(h, "docs", derived.docsSlug)),
                            feedbackSection(h, model),
                          ),
                        ...(toc.length > 1
                          ? [
                              h.nav
                                .attr("class", cx(prose.toc))
                                .attr("aria-label", "Nesta página")
                                .attr("data-toc", "")
                                .onMount(
                                  TocSpyMount({}).pipe(
                                    Mount.map((id) => AppMessage.MovedToc({ id })),
                                  ),
                                )
                                .children(
                                  h.p
                                    .attr("class", cx(prose.tocTitle))
                                    .children(icon(h, "list"), "Nesta página"),
                                  h.ul
                                    .attr("class", cx(prose.tocList))
                                    .onMount(FluidHover({ items: "a" }))
                                    .children(
                                      ...toc.map((entry) =>
                                        h.li.key(entry.id).children(
                                          h.a
                                            .attr(
                                              "class",
                                              cx(
                                                prose.tocLink,
                                                model.tocActive === entry.id && prose.tocLinkOn,
                                              ),
                                            )
                                            .attr("href", `#${entry.id}`)
                                            .children(entry.title),
                                        ),
                                      ),
                                    ),
                                ),
                            ]
                          : []),
                      ),
                    ]
                  : [
                      h.div.attr("class", "reveal-landing").children(
                        ...homeView(h, {
                          openSigner: AppMessage.RequestedOverlay({ kind: "signer" }),
                          dragOver: model.homeDragOver,
                          drag: (over) => AppMessage.ChangedHomeDrag({ over }),
                          drop: (files) => AppMessage.DroppedHomeFiles({ files }),
                        }),
                      ),
                    ];

    const searchItems = results.slice(0, 8).map((result, index) => ({
      value: searchValue(result, index),
      label: result.heading === "" ? result.title : result.heading,
      description: result.excerpt,
    }));

    const overlayView = [
      Dialog(h, {
        key: "signer-dialog",
        open: model.overlayOpen && model.overlayKind === "signer",
        onRequestOpen: AppMessage.RequestedOverlay({ kind: "signer" }),
        onRequestClose: AppMessage.ClosedOverlay(),
        title: "Assinar PDF",
        hideTrigger: true,
        width: "lg",
        className: "max-h-[calc(100dvh-2rem)] overflow-y-auto",
        content: () =>
          h.div.attr("data-overlay-panel", "").children(
            model.overlayKind === "signer"
              ? SignerPanel(h, {
                  key: `overlay-${model.signerDrop}`,
                  props: { preset: "rapida", files: model.droppedPdfs },
                  fallback: (result) => lazyFallback(h, result),
                })
              : null,
          ),
      }),
      Dialog(h, {
        key: "menu-dialog",
        open: model.overlayOpen && model.overlayKind === "menu",
        onRequestOpen: AppMessage.RequestedOverlay({ kind: "menu" }),
        onRequestClose: AppMessage.ClosedOverlay(),
        title: "Menu",
        hideTrigger: true,
        className:
          "left-auto right-0 top-0 h-dvh w-full max-w-[min(420px,100%)] translate-x-0 translate-y-0 rounded-none overflow-y-auto data-[closed]:translate-x-6 data-[starting-style]:translate-x-6 data-[ending-style]:translate-x-6 data-[closed]:scale-100 data-[starting-style]:scale-100 data-[ending-style]:scale-100",
        content: () =>
          h.div.attr("data-overlay-panel", "").children(
            mobileMenuView(h, {
              docs: derived.docs,
              currentRoute: derived.path,
              search: AppMessage.RequestedOverlay({ kind: "search" }),
              close: AppMessage.ClosedOverlay(),
            }),
          ),
      }),
      CommandDialog(h, {
        id: "site-search",
        open: model.overlayOpen && model.overlayKind === "search",
        generation: model.searchGeneration,
        onRequestOpen: AppMessage.RequestedOverlay({ kind: "search" }),
        onRequestClose: AppMessage.ClosedOverlay(),
        title: "Buscar na documentação",
        description: "Busque guias, conceitos e páginas da API.",
        placeholder: "Buscar na documentação",
        props: {
          items: searchItems,
          query: model.query,
          filter: () => true,
        },
        onQueryChange: (value) => AppMessage.ChangedQuery({ value }),
        onSelect: (value) => AppMessage.SelectedSearchResult({ value }),
        empty:
          model.query.trim() === ""
            ? "Digite para buscar guias e páginas de API."
            : `Nenhum resultado para “${model.query.trim()}”.`,
        footer: {
          hints: [
            { label: "Navegar", keys: ["up", "down"] },
            { label: "Abrir", keys: "enter" },
            { label: "Fechar", keys: "esc" },
          ],
        },
        renderItem: (item, index) => {
          const result = results[index];
          return result === undefined
            ? h.span.children(item.label)
            : h.span
                .attr("class", cx(searchStyles.hit))
                .children(
                  h.span
                    .attr("class", cx(searchStyles.section))
                    .children(result.heading === "" ? "Página" : result.title),
                  h.span
                    .attr("class", cx(searchStyles.title))
                    .children(
                      ...marked(
                        h,
                        result.heading === "" ? result.title : result.heading,
                        model.query,
                      ),
                    ),
                  ...(result.excerpt === ""
                    ? []
                    : [
                        h.span
                          .attr("class", cx(searchStyles.excerpt))
                          .children(...marked(h, result.excerpt, model.query)),
                      ]),
                );
        },
      }),
    ];

    return h.div
      .attr("class", cx("site", shell.site))
      .onMount(LoadTheme({}).pipe(Mount.map((theme) => AppMessage.ThemeLoaded({ theme }))))
      .children(
        h.a
          .attr("class", cx(shell.skipLink))
          .attr("href", "#conteudo")
          .children("Pular para o conteúdo"),
        h.header
          .attr(
            "class",
            cx("header", shell.header, shell.headerWide, overlayHeader && shell.headerOverlay),
          )
          .children(
            h.a
              .attr("class", cx("brand", shell.brand))
              .attr("href", homePath())
              .children(brandMark(h), "SignatureKit"),
            h.nav
              .attr(
                "class",
                cx("navigation", shell.navigation, overlayHeader && shell.navigationLight),
              )
              .attr("aria-label", "Navegação principal")
              .children(
                navMenuView(h, {
                  kind: "docs",
                  current: derived.docs,
                  pick: (href) => AppMessage.PickedLink({ href }),
                }),
                navMenuView(h, {
                  kind: "tools",
                  current: signing,
                  pick: (href) => AppMessage.PickedLink({ href }),
                }),
                navMenuView(h, {
                  kind: "resources",
                  current: derived.section !== undefined,
                  pick: (href) => AppMessage.PickedLink({ href }),
                }),
              ),
            h.div.attr("class", cx(shell.headerEnd)).children(
              h.a
                .attr(
                  "class",
                  cx(shell.searchButton, shell.wideOnly, overlayHeader && shell.searchButtonLight),
                )
                .attr("href", pagePath("search"))
                .attr("data-overlay", "search")
                .attr("aria-keyshortcuts", "Meta+K Control+K")
                .on("click", AppMessage.RequestedOverlay({ kind: "search" }), {
                  preventDefault: "always",
                })
                .children("Buscar", h.kbd.attr("class", cx(shell.kbd)).children("⌘K")),
              Tooltip(h, {
                key: "theme-tooltip",
                props: {
                  content: model.theme === "light" ? "Tema escuro" : "Tema claro",
                  side: "bottom",
                },
                trigger: (element) =>
                  element
                    .attr("type", "button")
                    .attr("class", cx(searchStyles.themeToggle))
                    .attr("data-theme-toggle", "")
                    .attr(
                      "aria-label",
                      model.theme === "light" ? "Mudar para tema escuro" : "Mudar para tema claro",
                    )
                    .on("click", AppMessage.ToggledTheme())
                    .children(themeIcon(h, model.theme)),
              }),
              githubLink(h, overlayHeader ? "light" : "dark"),
              h.a
                .attr("class", cx(shell.primary, shell.primarySmall, shell.wideOnly))
                .attr("href", pagePath("docs"))
                .children("Começar"),
              h.span.attr("class", cx(shell.compactOnly)).children(
                Tooltip(h, {
                  key: "search-tooltip",
                  props: { content: "Buscar", shortcut: "mod+k", side: "bottom" },
                  trigger: (element) =>
                    element
                      .attr("type", "button")
                      .attr("class", cx(shell.iconButton, overlayHeader && shell.iconLinkLight))
                      .attr("data-overlay", "search")
                      .attr("aria-haspopup", "dialog")
                      .attr("aria-label", "Buscar")
                      .on("click", AppMessage.RequestedOverlay({ kind: "search" }))
                      .children(icon(h, "search")),
                }),
                Tooltip(h, {
                  key: "menu-tooltip",
                  props: { content: "Menu", side: "bottom" },
                  trigger: (element) =>
                    element
                      .attr("type", "button")
                      .attr("class", cx(shell.iconButton, overlayHeader && shell.iconLinkLight))
                      .attr("data-overlay", "menu")
                      .attr("aria-haspopup", "dialog")
                      .attr("aria-label", "Menu")
                      .on("click", AppMessage.RequestedOverlay({ kind: "menu" }))
                      .children(icon(h, "menu")),
                }),
              ),
            ),
          ),
        h.main
          .attr("id", "conteudo")
          .attr("tabindex", "-1")
          .children(...mainContent),
        footerView(h, derived.path, model.homeCopied),
        toast,
        ...overlayView,
      );
  },
});

export const App = Component.provide(AppView, MermaidIds.layer);
