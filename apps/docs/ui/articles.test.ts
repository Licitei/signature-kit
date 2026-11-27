import { describe, expect, it } from "vitest";
import { DOMParser } from "@xmldom/xmldom";
import { Effect, Schema } from "effect";
import { UiSchema } from "@effect/ui";
import { Html, HtmlServer } from "@effect/ui/html";
import { parseContent } from "./content";
import { renderContent } from "./render-content";
import {
  ArticleDate,
  articles,
  blogTags,
  indexArticles,
  indexTags,
  resolveArticle,
  tagSlug,
} from "./articles";
import { handleServerRequest, renderPage } from "./entry.server";
import { prerenderPaths } from "./prerender";

const assets = { scripts: [], styles: [], modulePreloads: [] };

const alternateLanguages = (html: string) => {
  const document = new DOMParser({ onError: () => {} }).parseFromString(html, "text/html");
  return Array.from(document.getElementsByTagName("link")).flatMap((link) =>
    Array.from(link.attributes)
      .filter((attribute) => attribute.name.toLowerCase() === "hreflang")
      .map((attribute) => attribute.value),
  );
};

const formatDate = (value: string) =>
  new Date(value).toLocaleDateString("pt-BR", {
    day: "2-digit",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

const render = (path: string) => Effect.runPromise(renderPage(path, assets));

describe("Effect UI articles", () => {
  it("groups parsed articles into tags", () => {
    const first = parseContent(
      '---\ntitle: Primeiro\ndate: 2026-01-01\ntags: ["São Paulo & Effect", TypeScript]\n---\n',
    );
    const second = parseContent(
      '---\ntitle: Segundo\ndate: 2026-01-02\ntags: ["São Paulo & Effect"]\n---\n',
    );
    const instant = (content: typeof first) => {
      // [allow-run: test fixture decoding at the test boundary]
      const date = Effect.runSync(Schema.decodeUnknownEffect(ArticleDate)(content)).date;
      return { ...content, date: date.toISOString(), timestamp: date.getTime() };
    };
    const entries = indexArticles("blog", [
      { slug: "ação & api", content: instant(first) },
      { slug: "segundo", content: instant(second) },
    ]);
    const tags = indexTags(entries, (slug) =>
      slug === "ação & api" ? first : slug === "segundo" ? second : undefined,
    );
    expect(tags.map(({ slug }) => slug)).toEqual(["são-paulo-&-effect", "typescript"]);
    expect(tags[0]?.entries.map(({ title, href }) => ({ title, href }))).toEqual([
      { title: "Segundo", href: "/blog/segundo" },
      { title: "Primeiro", href: "/blog/a%C3%A7%C3%A3o%20%26%20api" },
    ]);
    expect(indexTags(entries, () => undefined)).toEqual([]);
  });

  it("indexes tag slugs and exposes only real tag routes", async () => {
    expect(
      parseContent('---\ntitle: Example\ntags: ["São Paulo & Effect", TypeScript]\n---\n').tags,
    ).toEqual(["São Paulo & Effect", "TypeScript"]);
    expect(tagSlug("São Paulo & Effect")).toBe("são-paulo-&-effect");
    const paths = prerenderPaths();
    expect(paths).toContain("/blog/tags");
    expect(blogTags().length).toBeGreaterThan(0);
    for (const tag of blogTags()) {
      const path = `/blog/tags/${encodeURIComponent(tag.slug)}`;
      expect(paths).toContain(path);
      const html = await render(path);
      expect(html).toContain("<!doctype html>");
    }
    const missing = await Effect.runPromise(
      handleServerRequest(new Request("https://example.test/blog/tags/not-a-real-tag"), assets),
    );
    expect(missing).toBeUndefined();
  }, 60_000);

  it("renders the tag index and detail with canonical metadata", async () => {
    const first = blogTags()[0];
    if (first === undefined) return expect.fail("Missing tag");
    const index = await render("/blog/tags");
    for (const tag of blogTags())
      expect(index).toContain(`/blog/tags/${encodeURIComponent(tag.slug)}`);
    const encoded = encodeURIComponent(first.slug);
    const detail = await render(`/blog/tags/${encoded}`);
    expect(detail).toContain(`href="https://signaturekit.dev/blog/tags/${encoded}"`);
    for (const entry of first.entries.slice(0, 3)) expect(detail).toContain(entry.title);
    expect(alternateLanguages(detail)).toEqual([]);
    expect(detail).not.toContain('name="robots"');
  }, 60_000);

  it("indexes Portuguese articles in reverse chronological order", () => {
    const blog = articles("blog");
    expect(blog.length).toBeGreaterThan(1);
    expect(blog.map((entry) => entry.timestamp)).toEqual(
      blog.map((entry) => entry.timestamp).sort((a, b) => b - a),
    );
    const changelog = articles("changelog");
    expect(changelog.length).toBeGreaterThan(1);
    expect(changelog.map((entry) => entry.timestamp)).toEqual(
      changelog.map((entry) => entry.timestamp).sort((a, b) => b - a),
    );
    expect(resolveArticle("changelog", "a1-node-esm-release")?.title).toBe(
      "A1 carrega no ESM nativo do Node",
    );
    expect(changelog.some((entry) => entry.href === "/changelog/a1-node-esm-release")).toBe(true);
    expect(prerenderPaths()).toContain("/changelog/a1-node-esm-release");
  });

  for (const section of ["blog", "changelog"] satisfies ("blog" | "changelog")[]) {
    it(`renders every ${section} article and index through the server`, async () => {
      const index = await render(`/${section}`);
      for (const entry of articles(section)) {
        expect(index).toContain(entry.title);
        expect(index).toContain(entry.href);
        const html = await render(entry.href);
        expect(html).toContain(entry.title);
        expect(html).toContain(
          section === "changelog"
            ? new Date(entry.date)
                .toLocaleDateString("pt-BR", { day: "numeric", month: "short", timeZone: "UTC" })
                .replace(".", "")
            : formatDate(entry.date),
        );
        expect(html).toContain(
          `href="https://signaturekit.dev/${section}/${encodeURIComponent(entry.slug)}"`,
        );
      }
    }, 120_000);
  }

  it("renders canonical metadata without translation alternates", async () => {
    for (const path of ["/changelog/a1-node-esm-release", articles("blog")[0]?.href ?? "/blog"]) {
      const html = await render(path);
      expect(html).toContain(`href="https://signaturekit.dev${path}"`);
      expect(html).toContain('lang="pt-BR"');
      expect(html).not.toContain('name="robots"');
      expect(alternateLanguages(html)).toEqual([]);
    }
  }, 60_000);

  it("renders social metadata with a fixed origin", async () => {
    const first = articles("blog")[0];
    for (const path of [
      "/",
      "/blog",
      "/blog/tags",
      "/assine-documentos-gratis",
      ...(first === undefined ? [] : [first.href]),
    ]) {
      const html = await render(path);
      expect(html).toContain('name="description"');
      expect(html).toContain('property="og:title"');
      expect(html).toContain('property="og:description"');
      expect(html).toContain('property="og:locale" content="pt_BR"');
      expect(html).toContain('property="og:site_name"');
      expect(html).toContain('name="twitter:title"');
    }
    const search = await render("/search?q=test");
    expect(search).toContain('name="robots" content="noindex"');
  }, 120_000);

  it("validates required dates and compares actual instants", () => {
    expect(Schema.decodeUnknownOption(ArticleDate)({})._tag).toBe("None");
    for (const date of ["invalid", "1", "2026-02-30"]) {
      expect(Schema.decodeUnknownOption(ArticleDate)({ date })._tag).toBe("None");
    }
    const entries = [
      { slug: "older", date: "2026-01-01T01:00:00+02:00" },
      { slug: "same-b", date: "2026-01-01T02:00:00+02:00" },
      { slug: "same-a", date: "2026-01-01T00:00:00Z" },
      { slug: "newest", date: "2026-01-01T00:30:00Z" },
    ].map(({ slug, date }) => {
      const content = parseContent(`---\ntitle: ${slug}\ndate: "${date}"\n---\n`);
      // [allow-run: test fixture decoding at the test boundary]
      const instant = Effect.runSync(Schema.decodeUnknownEffect(ArticleDate)(content)).date;
      return { slug, content: { ...content, date, timestamp: instant.getTime() } };
    });
    const indexed = indexArticles("blog", entries);
    expect(indexed.map((entry) => entry.slug)).toEqual(["newest", "same-a", "same-b", "older"]);
    expect(indexed[0]?.href).toBe("/blog/newest");
    expect(indexed[1]?.timestamp).toBe(indexed[2]?.timestamp);
    const first = entries[0];
    if (first === undefined) return expect.fail("Missing entry");
    expect(indexArticles("blog", [{ ...first, slug: "ação & api" }])[0]?.href).toBe(
      "/blog/a%C3%A7%C3%A3o%20%26%20api",
    );
  });

  it("fails malformed article metadata", () => {
    for (const source of ["---\ntitle: Português\ndate: 123\n---\n", "---\ntitle: [\n---\n"]) {
      expect(() => parseContent(source)).toThrow();
    }
  });

  it("preserves relative links in article content", async () => {
    const Message = UiSchema.TaggedEnum({ Noop: {} });
    const page = parseContent(
      "---\ntitle: Relative links\n---\n\n[Next](next-page) [Unsafe](javascript:alert%281%29)",
    );
    const component = Html.component({
      name: "ArticleLinksFixture",
      props: Schema.Struct({}),
      model: Schema.Null,
      message: Message,
    }).make({
      init: () => null,
      update: ($) => $.model,
      view: (h) => h.main(renderContent(page.nodes, h)),
    });
    const rendered = await Effect.runPromise(
      HtmlServer.renderToHtml(component, {}, { static: true }),
    );
    expect(rendered.html).toContain('href="next-page"');
    expect(rendered.html).not.toContain('href="javascript:');
  });

  it("rejects unknown articles and unsupported locale paths", async () => {
    for (const path of [
      "/blog/missing",
      "/changelog/missing",
      "/blog/a1-node-esm-release.pt-BR",
    ]) {
      const result = await Effect.runPromise(
        handleServerRequest(new Request(`https://signaturekit.dev${path}`), assets),
      );
      expect(result, path).toBeUndefined();
    }
    const legacy = await Effect.runPromise(
      handleServerRequest(new Request("https://signaturekit.dev/pt-br/blog"), assets),
    );
    expect(legacy === undefined || legacy.status === 301).toBe(true);
  });
});
