import * as stylex from "@stylexjs/stylex";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Schema } from "effect";
import type { Scope } from "effect";
import { docsNavigation } from "./content";
import { Dropdown } from "./fluid/components/dropdown";
import type { DropdownItem } from "./fluid/components/dropdown";
import { icon, groupIcon } from "./icons";
import type { IconName } from "./icons";
import { toolPages } from "./tool-pages";
import { pagePath } from "./routes";
import { FluidHover } from "./hover";
import { cx } from "./styles";
import { tokens } from "./styles/tokens.stylex";

export const NavMenuKind = Schema.Literals(["docs", "tools", "resources"]);
export type NavMenuKind = typeof NavMenuKind.Type;

export const signFreePath = pagePath("assine-documentos-gratis");

const groupBlurb: Record<string, string> = {
  Conceitos: "Runtime Effect, composição de PDFs e assinatura em lote.",
};

const resources: ReadonlyArray<{ title: string; hint: string; href: string; glyph: IconName }> = [
  {
    title: "pdf-core",
    hint: "Nosso motor de PDF em Rust e WebAssembly.",
    href: "/pdf-core",
    glyph: "zap",
  },
  { title: "Blog", hint: "Artigos e decisões de engenharia.", href: "/blog", glyph: "book" },
  { title: "Changelog", hint: "O que mudou em cada versão.", href: "/changelog", glyph: "list" },
  {
    title: "llms.txt",
    hint: "A documentação para agentes de IA.",
    href: "/llms.txt",
    glyph: "terminal",
  },
  {
    title: "GitHub",
    hint: "Código-fonte, issues e releases.",
    href: "https://github.com/Licitei/signature-kit",
    glyph: "external",
  },
];

const styles = stylex.create({
  trigger: {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    padding: "8px 10px 8px 14px",
    borderWidth: 0,
    borderRadius: "8px",
    backgroundColor: { default: "transparent", ":hover": "rgba(127, 127, 127, 0.14)" },
    color: "inherit",
    opacity: { default: 0.82, ":hover": 1 },
    ":active": { transform: "scale(0.97)" },
    font: "inherit",
    fontSize: "0.875rem",
    fontWeight: 500,
    cursor: "pointer",
    whiteSpace: "nowrap",
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  triggerOn: {
    opacity: 1,
    backgroundColor: "rgba(127, 127, 127, 0.14)",
  },
  chevron: {
    display: "inline-flex",
    fontSize: "0.75rem",
    transitionProperty: "transform",
    transitionDuration: "200ms",
  },
  chevronOpen: {
    transform: "rotate(180deg)",
  },
  feature: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    justifyContent: "flex-end",
    minHeight: "120px",
    margin: "4px 4px 0",
    padding: "14px",
    overflow: "hidden",
    borderRadius: "9px",
    backgroundColor: tokens.ink,
    backgroundImage: "url(/landing/drop-chapada.webp)",
    backgroundSize: "cover",
    backgroundPosition: "center 30%",
    imageRendering: "pixelated",
    color: "#ffffff",
    textDecoration: "none",
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  featureShade: {
    position: "absolute",
    inset: 0,
    backgroundImage: "linear-gradient(transparent 30%, rgba(7, 24, 32, 0.92))",
  },
  featureTitle: {
    position: "relative",
    fontSize: "1rem",
    fontWeight: 600,
    letterSpacing: "-0.02em",
  },
  featureHint: {
    position: "relative",
    marginTop: "4px",
    color: "rgba(255, 255, 255, 0.78)",
    fontSize: "0.8125rem",
    lineHeight: 1.45,
  },
  link: {
    display: "flex",
    alignItems: "flex-start",
    gap: "12px",
    padding: "10px",
    borderRadius: "10px",
    color: "inherit",
    textDecoration: "none",
    position: "relative",
    zIndex: 1,
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  sheet: {
    display: "grid",
    gap: "20px",
  },
  sheetSearch: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    height: "44px",
    paddingInline: "14px",
    borderRadius: "10px",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.line,
    backgroundColor: tokens.bgElevated,
    color: tokens.muted,
    fontSize: "0.9375rem",
    textDecoration: "none",
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  sheetFeature: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    justifyContent: "flex-end",
    minHeight: "112px",
    padding: "16px",
    overflow: "hidden",
    borderRadius: "12px",
    backgroundColor: tokens.ink,
    backgroundImage: "url(/landing/drop-chapada.webp)",
    backgroundSize: "cover",
    backgroundPosition: "center 30%",
    imageRendering: "pixelated",
    color: "#ffffff",
    textDecoration: "none",
    ":focus-visible": { outline: "none", boxShadow: tokens.focus },
  },
  sheetLabel: {
    margin: "0 0 6px",
    color: tokens.faint,
    fontFamily: tokens.mono,
    fontSize: "0.75rem",
  },
  sheetRows: {
    display: "grid",
    gap: "2px",
    marginInline: "-10px",
  },
  sheetGroup: {
    marginTop: "14px",
  },
  sheetGroupTitle: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    margin: "0 0 4px",
    fontSize: "0.875rem",
    fontWeight: 600,
  },
  sheetList: {
    display: "grid",
    margin: "0 0 0 7px",
    padding: 0,
    listStyle: "none",
    borderLeftWidth: "1px",
    borderLeftStyle: "solid",
    borderLeftColor: tokens.line,
  },
  sheetLink: {
    display: "block",
    marginLeft: "-1px",
    padding: "8px 0 8px 16px",
    borderLeftWidth: "1.5px",
    borderLeftStyle: "solid",
    borderLeftColor: "transparent",
    color: tokens.muted,
    fontSize: "0.9375rem",
    textDecoration: "none",
    ":focus-visible": { outline: "none", boxShadow: tokens.focus, borderRadius: "4px" },
  },
  sheetLinkOn: {
    borderLeftColor: tokens.teal,
    color: tokens.fg,
    fontWeight: 500,
  },
  glyph: {
    display: "grid",
    placeItems: "center",
    flexShrink: 0,
    width: "32px",
    height: "32px",
    borderRadius: "9px",
    borderWidth: "1px",
    borderStyle: "solid",
    borderColor: tokens.line,
    backgroundColor: tokens.bg,
    color: tokens.teal,
    fontSize: "1rem",
  },
  text: {
    display: "grid",
    gap: "2px",
    minWidth: 0,
  },
  title: {
    fontSize: "0.875rem",
    fontWeight: 500,
    lineHeight: 1.3,
  },
  hint: {
    color: tokens.faint,
    fontSize: "0.75rem",
    lineHeight: 1.4,
  },
});

const row = <Msg>(
  h: Html.H<Msg>,
  input: { href: string; title: string; hint: string; glyph: View.Input<Msg> },
): View.Input<Msg> =>
  h.a
    .attr("class", cx(styles.link))
    .attr("href", input.href)
    .children(
      h.span.attr("class", cx(styles.glyph)).children(input.glyph),
      h.span
        .attr("class", cx(styles.text))
        .children(
          h.span.attr("class", cx(styles.title)).children(input.title),
          h.span.attr("class", cx(styles.hint)).children(input.hint),
        ),
    );

const menuItems = (kind: NavMenuKind): ReadonlyArray<DropdownItem & { glyph: IconName }> => {
  if (kind === "docs")
    return [
      { value: pagePath("docs"), label: "Introdução", glyph: "book" },
      ...docsNavigation()
        .filter((group) => groupBlurb[group.title] !== undefined)
        .map((group) => ({
          value: group.links[0]?.href ?? pagePath("docs"),
          label: group.title,
          glyph: groupIcon(group.title),
        })),
    ];
  if (kind === "tools")
    return toolPages.map((page) => ({
      value: `/${page.path}`,
      label: page.nav.label,
      glyph: page.nav.glyph,
    }));
  return resources.map((resource) => ({
    value: resource.href,
    label: resource.title,
    glyph: resource.glyph,
  }));
};

const featureCard = <Msg>(h: Html.H<Msg>): View.Content<Msg> =>
  h.a
    .attr("class", cx(styles.feature))
    .attr("href", signFreePath)
    .children(
      h.span.attr("class", cx(styles.featureShade)),
      h.span.attr("class", cx(styles.featureTitle)).children("Assinar PDF grátis"),
      h.span
        .attr("class", cx(styles.featureHint))
        .children("Com certificado A1, no navegador. Nada é enviado a servidores."),
    );

export const mobileMenuView = <Msg>(
  h: Html.H<Msg>,
  input: { docs: boolean; currentRoute: string; search: Msg; close: Msg },
): View.Input<Msg> =>
  h.div.attr("class", cx(styles.sheet)).children(
    h.a
      .attr("class", cx(styles.sheetSearch))
      .attr("href", pagePath("search"))
      .on("click", input.search, { preventDefault: "always" })
      .children(icon(h, "search"), "Buscar na documentação"),
    h.a
      .attr("class", cx(styles.sheetFeature))
      .attr("href", signFreePath)
      .on("click", input.close)
      .children(
        h.span.attr("class", cx(styles.featureShade)),
        h.span.attr("class", cx(styles.featureTitle)).children("Assinar PDF grátis"),
        h.span
          .attr("class", cx(styles.featureHint))
          .children("Com certificado A1, no navegador. Nada é enviado a servidores."),
      ),
    h.div.children(
      h.p.attr("class", cx(styles.sheetLabel)).children("Documentação"),
      ...(input.docs
        ? docsNavigation().map((group) =>
            h.div
              .key(group.title)
              .attr("class", cx(styles.sheetGroup))
              .children(
                h.p
                  .attr("class", cx(styles.sheetGroupTitle))
                  .children(icon(h, groupIcon(group.title)), group.title),
                h.ul.attr("class", cx(styles.sheetList)).children(
                  ...group.links.map((link) =>
                    h.li.key(link.href).children(
                      h.a
                        .attr(
                          "class",
                          cx(
                            styles.sheetLink,
                            link.href === input.currentRoute && styles.sheetLinkOn,
                          ),
                        )
                        .attr("href", link.href)
                        .attr("aria-current", link.href === input.currentRoute ? "page" : undefined)
                        .children(link.title),
                    ),
                  ),
                ),
              ),
          )
        : [
            h.div
              .attr("class", cx(styles.sheetRows))
              .onMount(FluidHover({ items: "a" }))
              .children(
                ...docsNavigation()
                  .filter((group) => groupBlurb[group.title] !== undefined)
                  .map((group) =>
                    h.div.key(group.title).children(
                      row(h, {
                        href: group.links[0]?.href ?? pagePath("docs"),
                        title: group.title,
                        hint: groupBlurb[group.title] ?? "",
                        glyph: icon(h, groupIcon(group.title)),
                      }),
                    ),
                  ),
              ),
          ]),
    ),
    h.div.children(
      h.p.attr("class", cx(styles.sheetLabel)).children("Ferramentas"),
      h.div
        .attr("class", cx(styles.sheetRows))
        .onMount(FluidHover({ items: "a" }))
        .children(
          ...toolPages
            .filter((page) => `/${page.path}` !== signFreePath)
            .map((page) =>
              h.div.key(page.path).children(
                row(h, {
                  href: `/${page.path}`,
                  title: page.nav.label,
                  hint: page.nav.hint,
                  glyph: icon(h, page.nav.glyph),
                }),
              ),
            ),
        ),
    ),
    h.div.children(
      h.p.attr("class", cx(styles.sheetLabel)).children("Recursos"),
      h.div
        .attr("class", cx(styles.sheetRows))
        .onMount(FluidHover({ items: "a" }))
        .children(
          ...resources.map((resource) =>
            h.div.key(resource.title).children(
              row(h, {
                href: resource.href,
                title: resource.title,
                hint: resource.hint,
                glyph: icon(h, resource.glyph),
              }),
            ),
          ),
        ),
    ),
  );

const labels: Record<NavMenuKind, string> = {
  docs: "Docs",
  tools: "Ferramentas",
  resources: "Recursos",
};

export const navMenuView = <Msg>(
  h: Html.H<Msg>,
  input: {
    kind: NavMenuKind;
    current: boolean;
    pick: (href: string) => Msg;
  },
): View.Input<Msg, Scope.Scope> => {
  const items = menuItems(input.kind);
  return Dropdown(h, {
    key: `nav-${input.kind}`,
    props: { label: labels[input.kind], items, placement: "bottom-start" },
    menuWidth: input.kind === "tools" ? 300 : 280,
    onPick: input.pick,
    header: input.kind === "docs" ? featureCard(h) : undefined,
    itemIcon: (item) => {
      const glyph = items.find((entry) => entry.value === item.value)?.glyph;
      return glyph === undefined ? undefined : icon(h, glyph);
    },
    trigger: (element, open) =>
      element
        .attr("type", "button")
        .attr("class", cx(styles.trigger, (input.current || open) && styles.triggerOn))
        .attr("data-nav-menu", input.kind)
        .children(
          labels[input.kind],
          h.span
            .attr("class", cx(styles.chevron, open && styles.chevronOpen))
            .attr("aria-hidden", "true")
            .children(icon(h, "chevron")),
        ),
  });
};
