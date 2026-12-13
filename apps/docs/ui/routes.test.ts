import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { homePath, pagePath } from "./routes";
import { handleServerRequest, isKnownPath, renderPage } from "./entry.server";
import { prerenderPaths } from "./prerender";

const assets = { scripts: [], styles: [], modulePreloads: [] };

describe("public routes", () => {
  it("covers the prerender inventory with canonical known paths", () => {
    const paths = prerenderPaths();
    expect(paths.length).toBeGreaterThan(0);
    expect(new Set(paths).size).toBe(paths.length);
    for (const path of paths) {
      expect(path.startsWith("/"), path).toBe(true);
      expect(path.includes("//"), path).toBe(false);
      expect(path === "/" || !path.endsWith("/"), path).toBe(true);
      expect(isKnownPath(path), path).toBe(true);
    }
    expect(homePath()).toBe("/");
    expect(pagePath("docs")).toBe("/docs");
    expect(isKnownPath("/not-a-page")).toBe(false);
    expect(isKnownPath("/en-US/docs")).toBe(false);
  });

  it("encodes prerendered paths in rendered canonical links", async () => {
    const tags = prerenderPaths().filter((path) => path.startsWith("/blog/tags/"));
    for (const path of tags) {
      const html = await Effect.runPromise(renderPage(path, assets));
      expect(html, path).toContain(`href="https://signaturekit.dev${path}"`);
      expect(html, path).toContain("canonical");
    }
  }, 60_000);

  it("rejects retired locale-prefixed routes", async () => {
    for (const path of ["/en-US", "/pt-BR/docs", "/en-US/search?q=a+%26+b", "/en-US/sign-free"]) {
      const response = await Effect.runPromise(
        handleServerRequest(new Request(`https://signaturekit.dev${path}`), assets),
      );
      expect(response, path).toBeUndefined();
    }
  });

  it("serves known pages and rejects unknown pages at the server boundary", async () => {
    for (const path of ["/", "/search?q=a+%26+b", "/assine-documentos-gratis", "/docs"]) {
      const response = await Effect.runPromise(
        handleServerRequest(new Request(`https://signaturekit.dev${path}`), assets),
      );
      expect(response, path).toBeDefined();
      expect(response?.status, path).toBe(200);
      expect(response?.headers.get("content-type")).toContain("text/html");
    }
    const missing = await Effect.runPromise(
      handleServerRequest(new Request("https://signaturekit.dev/not-a-page"), assets),
    );
    expect(missing).toBeUndefined();
  }, 60_000);
});
