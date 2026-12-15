import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html, HtmlServer } from "effect/ui/html";
import { searchDocs } from "./search";
import { parseContent } from "./content-compile";
import { renderContent } from "./render-content";
import { renderPage } from "./entry.server";
import { MermaidIds } from "./mermaid";

const assets = { scripts: [], styles: [], modulePreloads: [] };

const Message = UiSchema.TaggedEnum({ Noop: {} });

const renderNodes = (source: string) => {
  const page = parseContent(source);
  const component = Html.component({
    name: "SearchFixture",
    props: Schema.Struct({}),
    model: Schema.Null,
    message: Message,
  }).make({
    init: () => null,
    update: ($) => $.model,
    view: (h) => h.main.children(...renderContent(page.nodes, h)),
  });
  return Effect.runPromise(
    HtmlServer.renderToHtml(component, {}, { static: true }).pipe(Effect.provide(MermaidIds.layer)),
  ).then((rendered) => rendered.html);
};

describe("documentation search", () => {
  it("indexes visible literal expressions rendered by SSR", async () => {
    const source = '---\ntitle: Fixture\n---\n\nBefore {"unique needle"} after\n\n{12345}';
    const page = parseContent(source);
    const pages = [{ slug: "fixture", page }];
    const html = await renderNodes(source);
    for (const term of ["unique needle", "12345"]) {
      expect(html).toContain(term);
      expect(searchDocs(term, pages).length).toBeGreaterThan(0);
    }
  });

  it("finds titles and body text in the corpus without a locale prefix", () => {
    expect(searchDocs("introdução").some((result) => result.href === "/docs")).toBe(true);
    const accented = searchDocs("navegador");
    expect(accented.length).toBeGreaterThan(0);
    expect(accented.every((result) => result.href.startsWith("/docs"))).toBe(true);
    expect(searchDocs("CERTIFICADO")).toEqual(searchDocs("certificado"));
    const unaccented = searchDocs("introducao");
    expect(unaccented.length).toBeGreaterThan(0);
    expect(unaccented).toEqual(searchDocs("introdução"));
  });

  it("bounds unsafe queries", () => {
    expect(searchDocs(" ")).toEqual([]);
    expect(searchDocs("x".repeat(201))).toEqual([]);
    expect(searchDocs("<script>alert(1)</script>")).toEqual([]);
  });

  it("indexes sections with rendered explicit anchors", async () => {
    const results = searchDocs("arquitetura");
    expect(results.length).toBeGreaterThan(0);
    for (const result of results.slice(0, 3)) {
      const [path, anchor] = result.href.split("#");
      const html = await Effect.runPromise(renderPage(path ?? "/docs", assets));
      if (anchor !== undefined && anchor.length > 0)
        expect(html).toContain(`id="${decodeURIComponent(anchor)}"`);
    }
  }, 30_000);

  it("escapes SSR query flags in markup and serialized state", async () => {
    const malicious = "</script><script>alert(1)</script>";
    const html = await Effect.runPromise(
      renderPage(`/search?q=${encodeURIComponent(malicious)}`, assets),
    );
    expect(html).not.toContain(malicious);
    const state = /<script type="application\/json" id="eui-state">(.*?)<\/script>/s.exec(
      html,
    )?.[1];
    expect(state).toBeDefined();
    expect(state).not.toContain("</script>");
    const input = /<input[^>]*name="q"[^>]*>/.exec(html)?.[0];
    expect(input).toBeDefined();
    expect(input).not.toContain("<script>");
    expect(input).toContain('maxlength="200"');
  }, 30_000);

  it("renders a GET search and results on the server", async () => {
    const html = await Effect.runPromise(renderPage("/search?q=reconstru%C3%A7%C3%A3o", assets));
    expect(html).toContain('action="/search"');
    expect(html).toContain('name="q"');
    expect(html).toContain('value="reconstrução"');
    expect(html).toContain('href="/docs"');
    expect(html).not.toMatch(/href="\/(en-US|pt-BR)\//);
    const empty = await Effect.runPromise(renderPage("/search", assets));
    expect(empty).not.toContain('value="reconstrução"');
  }, 30_000);
});

it("bounds results and excerpts", () => {
  const filler = "palavra ".repeat(40);
  const page = parseContent(
    `---\ntitle: Guia\n---\n\n## Assinar\n\n${filler}certificado final.\n\n## Assinar\n\ncertificado de novo.\n`,
  );
  const results = searchDocs("certificado", [{ slug: "guia", page }]);
  expect(results.length).toBeGreaterThan(0);
  expect(results.length).toBeLessThanOrEqual(20);
  for (const result of results) expect(result.excerpt.length).toBeLessThanOrEqual(200);
});
