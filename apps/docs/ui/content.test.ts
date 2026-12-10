import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "@effect/ui";
import { Html, HtmlServer } from "@effect/ui/html";
import { contentPaths, docsNavigation, resolveContent } from "./content";
import { parseContent } from "./content-compile";
import { renderContent } from "./render-content";
import { handleServerRequest, renderPage } from "./entry.server";

const assets = { scripts: [], styles: [], modulePreloads: [] };

const Message = UiSchema.TaggedEnum({ Noop: {} });

const fixture = (source: string) => {
  const page = parseContent(source);
  return Html.component({
    name: "ContentFixture",
    props: Schema.Struct({}),
    model: Schema.Null,
    message: Message,
  }).make({
    init: () => null,
    update: ($) => $.model,
    view: (h) => h.main.children(...renderContent(page.nodes, h)),
  });
};

const render = (source: string) =>
  Effect.runPromise(HtmlServer.renderToHtml(fixture(source), {}, { static: true })).then(
    (rendered) => rendered.html,
  );

const captureBuilder = async () => {
  let captured: Html.H<typeof Message.Type> | undefined;
  const Capture = Html.component({
    name: "CaptureBuilder",
    props: Schema.Struct({}),
    model: Schema.Null,
    message: Message,
  }).make({
    init: () => null,
    update: ($) => $.model,
    view: (h) => {
      captured = h;
      return h.div();
    },
  });
  await Effect.runPromise(HtmlServer.renderToHtml(Capture, {}, { static: true }));
  if (captured === undefined) return expect.fail("Missing captured builder");
  return captured;
};

const expectInvalid = async (source: string, message?: string) => {
  const h = await captureBuilder();
  const page = parseContent(source);
  if (message === undefined) expect(() => renderContent(page.nodes, h)).toThrow();
  else expect(() => renderContent(page.nodes, h)).toThrow(message);
};

describe("Effect UI content", () => {
  it("resolves the pt-BR corpus and the navigation without a locale prefix", () => {
    expect(resolveContent("docs", "")?.title).toBe("Introdução ao SignatureKit 2.0");
    expect(resolveContent("docs", "index")?.title).toBe("Introdução ao SignatureKit 2.0");
    const groups = docsNavigation();
    expect(groups.map((group) => group.title)).toEqual([
      "Visão geral",
      "Comece aqui",
      "Documentos PDF",
      "Assinatura A1",
      "Conceitos",
      "Referência",
    ]);
    const links = groups.flatMap((group) => group.links);
    expect(links).toHaveLength(16);
    expect(links.some((link) => link.href === "/docs/pdf/signable")).toBe(true);
    expect(links.some((link) => link.href === "/docs/signing/choose-placement")).toBe(true);
    expect(links.some((link) => link.href === "/docs/pdf/compose")).toBe(true);
    expect(links.some((link) => link.href === "/docs/signing/batch")).toBe(true);
    expect(links.some((link) => link.href === "/docs/signing/validate")).toBe(true);
    expect(links.every((link) => !/^\/(en-US|pt-BR)\//.test(link.href))).toBe(true);
    expect(resolveContent("docs", "missing")).toBeUndefined();
    expect(contentPaths().some((path) => path.endsWith(".pt-BR"))).toBe(false);
  });

  it("renders every corpus file through the server entry", async () => {
    for (const path of contentPaths()) {
      const [section, ...parts] = path.split("/");
      const slug = parts.join("/");
      const page = resolveContent(section ?? "", slug);
      expect(page, path).toBeDefined();
      const route = `/${section}${section === "docs" && slug === "index" ? "" : `/${slug.split("/").map(encodeURIComponent).join("/")}`}`;
      const html = await Effect.runPromise(renderPage(route, assets));
      expect(html, path).toContain(page?.title ?? "");
    }
  }, 120_000);

  it("renders the fixture with headings, tables, expressions and safe links", async () => {
    const html = await render(
      '---\ntitle: Example\n---\n\n## A *nested* [link](/ok)\n\n## A *nested* [link](/ok)\n\n## Catálogo de erros [#error-catalog]\n\n| One | Two |\n| --- | --- |\n| A | B |\n\n<Cards>\n<Card title="Next" href="javascript:alert(1)" />\n</Cards>\n\n[unsafe](javascript:alert%281%29)\n\n{"hello"}\n\n```mermaid\na --> b\n```',
    );
    expect(html).toContain('id="a-nested-link"');
    expect(html).toContain('id="a-nested-link-1"');
    expect(html).toContain('id="error-catalog"');
    expect(html).not.toContain("[#error-catalog]");
    expect(html).toMatch(/<thead><tr><th[^>]*>One<\/th>/);
    expect(html).toMatch(/<tbody><tr><td[^>]*>A<\/td><td[^>]*>B<\/td><\/tr><\/tbody>/);
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("hello");
    expect(html).toContain("a --&gt; b");
    expect(html).toContain("data-mermaid-output");
    expect(html).toContain("data-mermaid-fallback");
  });

  it("splits phrasing around nested flow components", async () => {
    const source =
      '---\ntitle: Flow\n---\n\nBefore <Steps><Step title="One">Body</Step></Steps> after\n\n*Em before <Callout title="Notice">Inside **bold**</Callout> em after*\n\n- List before <Cards><Card title="Card">Card body</Card></Cards> list after\n\n<Callout>Outer before <Steps><Step title="Nested">Nested body</Step></Steps> outer after</Callout>';
    const html = await render(source);
    expect(html).toMatch(
      /<p[^>]*>Before <\/p><ol class="steps[^"]*"><li[^>]*>(?:<h3[^>]*>One<\/h3>)?Body<\/li><\/ol><p[^>]*> after<\/p>/,
    );
    expect(html).toContain(' class="callout info');
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain('List before </p><div class="cards');
    expect(html).toContain(" list after");
    expect(html).toMatch(
      /Outer before <\/p><ol class="steps[^"]*"><li[^>]*>(?:<h3[^>]*>Nested<\/h3>)?Nested body<\/li><\/ol><p[^>]*> outer after/,
    );
  });

  it("preserves nested card and link phrasing and rejects unsupported components", async () => {
    const source =
      '---\ntitle: Nested\n---\n\n[Link before <Callout>Notice</Callout> link after](/ok)\n\nBefore <Card title="Outer">card before *em <Steps><Step title="One">Body</Step></Steps> tail*</Card> after';
    const html = await render(source);
    expect(html).toMatch(
      /<p[^>]*><a[^>]*href="\/ok"[^>]*>Link before <\/a><\/p><(aside|div)[^>]*class="callout info[^"]*"[^>]*>/,
    );
    expect(html).toContain("Notice");
    expect(html).toMatch(/<a[^>]*href="\/ok"[^>]*> link after<\/a>/);
    expect(html).toContain("<strong>Outer</strong>");
    expect(html).toContain("card before ");
    await expectInvalid(
      "---\ntitle: Unsupported\n---\n\nBefore <Unknown><Steps><Step>Body</Step></Steps></Unknown> after",
      "Unsupported MDX component: Unknown",
    );
  });

  it("rejects invalid block contexts and blocks DEL in URLs", async () => {
    for (const body of [
      "Before <Step>Body</Step> after",
      "## Before <Callout>Notice</Callout>",
      "| Head |\n| --- |\n| Before <Callout>Notice</Callout> |",
      "<Steps>Unexpected text</Steps>",
    ]) {
      await expectInvalid(`---\ntitle: Invalid\n---\n\n${body}`);
    }
    const page = parseContent("---\ntitle: URL\n---\n\n[link](/safe) ![image](/safe)");
    for (const node of page.nodes) {
      if (node.type === "paragraph") {
        for (const child of node.children) {
          if (child.type === "link" || child.type === "image")
            child.url = "https://example.com/a\u007fb";
        }
      }
    }
    const unsafe = Html.component({
      name: "UnsafeFixture",
      props: Schema.Struct({}),
      model: Schema.Null,
      message: Message,
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) => h.main.children(...renderContent(page.nodes, h)),
    });
    const result = await Effect.runPromise(HtmlServer.renderToHtml(unsafe, {}, { static: true }));
    expect(result.html).toMatch(/<a href[\s>]/);
    expect(result.html).toContain(">link</a>");
    expect(result.html).toMatch(/<img src[\s>]/);
    expect(result.html).not.toContain("example.com/a");
  });

  it("builds a table of contents whose ids match the rendered heading anchors", async () => {
    const source =
      "---\ntitle: Toc\n---\n\n## Same\n\n### Nested only\n\n## First [#same]\n\n## Same\n\n<Callout>\n\n## Inside callout\n\n</Callout>\n\n## Último [#Mixed.ID]";
    const toc = parseContent(source).toc;
    expect(toc).toEqual([
      { id: "same", title: "Same" },
      { id: "same-1", title: "First" },
      { id: "same-2", title: "Same" },
      { id: "inside-callout", title: "Inside callout" },
      { id: "Mixed.ID", title: "Último" },
    ]);
    const html = await render(source);
    for (const entry of toc)
      expect(html).toMatch(new RegExp(`<h2[^>]*id="${entry.id.replace(/[.]/g, "\\.")}"`));
    expect(html).toContain('id="nested-only"');
  });

  it("deduplicates explicit and automatic headings in document order", async () => {
    const html = await render(
      "---\ntitle: Example\n---\n\n## Same\n\n## First [#same]\n\n## Second [#same]\n\n## Same\n\n## First [#Mixed.ID]\n\n## Second [#Mixed.ID]",
    );
    for (const id of ["same", "same-1", "same-2", "same-3", "Mixed.ID", "Mixed.ID-1"]) {
      expect(html.split(`id="${id}"`).length).toBeGreaterThanOrEqual(2);
    }
  });

  it("renders substantial real documentation content including links and code", async () => {
    const introduction = await Effect.runPromise(renderPage("/docs", assets));
    expect(introduction).toContain("SignatureKit 2.0 começa no navegador");
    expect(introduction).toContain('href="https://github.com/Licitei/signature-kit');
    const compose = await Effect.runPromise(renderPage("/docs/pdf/compose", assets));
    expect(compose).toContain("Composição de PDF");
    expect(compose).toContain("worker local");
    expect(compose).toContain("@signature-kit/engine/compose");
  }, 30_000);

  it("rejects malformed frontmatter and unsupported expressions", async () => {
    for (const source of [
      "---\ntitle: [\n---\n",
      "---\ntitle: Example\ndate: 123\n---\n",
      "---\ntitle: Example\n",
      "No frontmatter",
    ]) {
      expect(() => parseContent(source)).toThrow();
    }
    expect(parseContent("---\ntitle: Docs without a date\n---\n").title).toBe(
      "Docs without a date",
    );
    expect(() => parseContent("---\ntitle: Example\n---\n\n{danger()}")).toThrow(
      "Unsupported MDX expression",
    );
    await expectInvalid(
      "---\ntitle: Example\n---\n\n<Card title={danger()} />",
      "Unsupported attributes on Card",
    );
    await expectInvalid(
      "---\ntitle: Example\n---\n\n<Card {...props} />",
      "Unsupported attributes on Card",
    );
  });

  it("returns no response for missing content at the server boundary", async () => {
    const result = await Effect.runPromise(
      handleServerRequest(new Request("https://signaturekit.dev/docs/missing"), assets),
    );
    expect(result).toBeUndefined();
  });
});
