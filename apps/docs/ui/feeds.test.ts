import { describe, expect, it } from "vitest";
import { Effect, Predicate } from "effect";
import { createServer } from "node:http";
import { once } from "node:events";
import { DOMParser } from "@xmldom/xmldom";
import { articles, blogTags } from "./articles";
import { contentPaths, resolveContent } from "./content";
import { renderRss, feedResponse } from "./feeds";
import { prerenderPaths } from "./prerender";

const response = async (path: string, method = "GET") =>
  Effect.runPromise(feedResponse(new Request(`https://example.test${path}`, { method })));

const parse = (xml: string) =>
  new DOMParser({
    onError: (level, message) => {
      if (level !== "warning") expect.fail(message);
    },
  }).parseFromString(xml, "application/xml");

describe("feeds", () => {
  it("renders the RSS feed from actual articles", async () => {
    const result = await response("/blog/rss.xml?secret=ignored");
    expect(result?.status).toBe(200);
    expect(result?.headers.get("content-type")).toBe("application/rss+xml; charset=utf-8");
    if (result === undefined) return expect.fail("Expected response");
    const document = parse(await result.text());
    expect(
      document.getElementsByTagName("channel")[0]?.getElementsByTagName("title")[0]?.textContent,
    ).toBe("Blog do SignatureKit");
    expect(document.getElementsByTagName("language")[0]?.textContent).toBe("pt-BR");
    expect(document.getElementsByTagName("item").length).toBeGreaterThan(0);
    expect(
      document.getElementsByTagName("item")[0]?.getElementsByTagName("title")[0]?.textContent,
    ).toBe(articles("blog")[0]?.title);
    expect(
      Array.from(document.getElementsByTagName("item")).map((item) => [
        item.getElementsByTagName("link")[0]?.textContent,
        item.getElementsByTagName("pubDate")[0]?.textContent,
      ]),
    ).toEqual(
      articles("blog").map((entry) => [
        `https://signaturekit.dev${entry.href}`,
        new Date(entry.timestamp).toUTCString(),
      ]),
    );
  });

  it("escapes reserved characters in XML text and URLs", () => {
    const entry = articles("blog")[0];
    if (entry === undefined) return expect.fail("Missing article");
    const document = parse(
      renderRss([
        { ...entry, title: `A & <B> "C" 'D'`, description: "one & two", href: "/blog/a&b" },
      ]),
    );
    const item = document.getElementsByTagName("item")[0];
    expect(item?.getElementsByTagName("title")[0]?.textContent).toBe(`A & <B> "C" 'D'`);
    expect(item?.getElementsByTagName("description")[0]?.textContent).toBe("one & two");
    expect(item?.getElementsByTagName("link")[0]?.textContent).toBe(
      "https://signaturekit.dev/blog/a%26b",
    );
  });

  it("lists canonical pages and validated article dates", async () => {
    const result = await response("/sitemap.xml");
    expect(result?.status).toBe(200);
    if (result === undefined) return expect.fail("Expected response");
    const document = parse(await result.text());
    const entries = Array.from(document.getElementsByTagName("url"));
    const expected = prerenderPaths().filter((path) => path !== "/search");
    expect(entries.length).toBeGreaterThan(0);
    expect(
      entries
        .map((entry) => entry.getElementsByTagName("loc")[0]?.textContent ?? "")
        .sort((a, b) => a.localeCompare(b)),
    ).toEqual(
      expected.map((path) => `https://signaturekit.dev${path}`).sort((a, b) => a.localeCompare(b)),
    );
    for (const entry of entries) expect(entry.getElementsByTagName("xhtml:link").length).toBe(0);
    const find = (path: string) =>
      entries.find(
        (entry) =>
          entry.getElementsByTagName("loc")[0]?.textContent === `https://signaturekit.dev${path}`,
      );
    const first = articles("blog")[0];
    if (first !== undefined)
      expect(find(first.href)?.getElementsByTagName("lastmod")[0]?.textContent).toBe(first.date);
    const release = articles("changelog").find((entry) => entry.slug === "a1-node-esm-release");
    if (release !== undefined)
      expect(find(release.href)?.getElementsByTagName("lastmod")[0]?.textContent).toBe(
        release.date,
      );
    expect(find("/docs")).toBeDefined();
    expect(find("/en-US/docs")).toBeUndefined();
  });

  it("serves feeds over HTTP without reflecting hostile hosts", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const context = yield* Effect.context<never>();
          const server = yield* Effect.acquireRelease(
            Effect.sync(() =>
              createServer((request, reply) => {
                const handle = async () => {
                  const result = await Effect.runPromiseWith(context)(
                    feedResponse(
                      new Request(
                        `http://${request.headers.host ?? "localhost"}${request.url ?? "/"}`,
                        { method: request.method },
                      ),
                    ),
                  );
                  if (result === undefined) {
                    reply.writeHead(404).end();
                    return;
                  }
                  reply.writeHead(result.status, Object.fromEntries(result.headers.entries()));
                  reply.end(await result.text());
                };
                handle().catch((error: unknown) =>
                  reply.destroy(Predicate.isError(error) ? error : undefined),
                );
              }),
            ),
            (server) =>
              Effect.promise(
                () =>
                  new Promise<void>((resolve, reject) => {
                    server.closeAllConnections();
                    server.close((error) =>
                      error !== undefined &&
                      (!("code" in error) || error.code !== "ERR_SERVER_NOT_RUNNING")
                        ? reject(error)
                        : resolve(),
                    );
                  }),
              ).pipe(Effect.timeout("3 seconds"), Effect.orDie),
          );
          server.listen(0, "127.0.0.1");
          yield* Effect.promise(() => once(server, "listening"));
          const address = server.address();
          if (address === null || typeof address === "string")
            return expect.fail("Missing server address");
          const origin = `http://127.0.0.1:${address.port}`;
          yield* Effect.promise(async (signal) => {
            const get = await fetch(`${origin}/sitemap.xml`, { signal });
            expect(get.status).toBe(200);
            expect(parse(await get.text()).documentElement?.localName).toBe("urlset");
            const head = await fetch(`${origin}/blog/rss.xml`, { method: "HEAD", signal });
            expect(head.status).toBe(200);
            expect(await head.text()).toBe("");
            const hostile = await fetch(`${origin}/blog/rss.xml`, {
              headers: { host: "evil.example", "x-forwarded-host": "evil.example" },
              signal,
            });
            expect(await hostile.text()).not.toContain("evil.example");
          });
        }),
      ).pipe(Effect.timeout("10 seconds")),
    );
  }, 15000);

  it("honors HEAD and rejects invalid routes and methods", async () => {
    for (const path of ["/sitemap.xml", "/blog/rss.xml"]) {
      const head = await response(path, "HEAD");
      expect(head?.status).toBe(200);
      expect(head?.headers.get("content-type")).toBe(
        path === "/sitemap.xml" ? "application/xml" : "application/rss+xml; charset=utf-8",
      );
      expect(await head?.text()).toBe("");
      const post = await response(path, "POST");
      expect(post?.status).toBe(405);
      expect(post?.headers.get("allow")).toBe("GET, HEAD");
    }
    for (const path of ["/blog/missing", "/sitemap.xml/missing", "/fr-FR/blog/rss.xml"])
      expect(await response(path)).toBeUndefined();
  });

  it("keeps the sitemap inventory aligned with tags and docs content", () => {
    const paths = prerenderPaths();
    const docs = contentPaths()
      .filter((path) => path.startsWith("docs/"))
      .map((path) => path.slice(5));
    for (const slug of docs) {
      const expected = `/docs${slug === "index" ? "" : `/${slug}`}`;
      expect(paths, expected).toContain(expected);
    }
    for (const tag of blogTags())
      expect(paths).toContain(`/blog/tags/${encodeURIComponent(tag.slug)}`);
    for (const path of contentPaths().filter((path) => path.startsWith("docs/")))
      expect(resolveContent("docs", path.slice(5))).toBeDefined();
  });
});
