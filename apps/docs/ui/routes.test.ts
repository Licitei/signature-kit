import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import { homePath, legacyLocaleRedirect, pagePath } from "./routes";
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

  it("maps legacy locale prefixes to unprefixed paths", () => {
    expect(legacyLocaleRedirect("/pt-BR")).toBe("/");
    expect(legacyLocaleRedirect("/en-US/")).toBe("/");
    expect(legacyLocaleRedirect("/pt-BR/docs/get-started")).toBe("/docs/get-started");
    expect(legacyLocaleRedirect("/en-US/sign-free")).toBe("/assine-documentos-gratis");
    expect(legacyLocaleRedirect("/docs")).toBeUndefined();
    expect(legacyLocaleRedirect("/fr-FR/docs")).toBeUndefined();
  });

  it("redirects legacy locale URLs permanently and preserves the query", async () => {
    for (const [from, to] of [
      ["/en-US", "/"],
      ["/pt-BR/docs", "/docs"],
      ["/en-US/search?q=a+%26+b", "/search?q=a+%26+b"],
      ["/en-US/sign-free", "/assine-documentos-gratis"],
    ]) {
      const response = await Effect.runPromise(
        handleServerRequest(new Request(`https://signaturekit.dev${from}`), assets),
      );
      expect(response, from).toBeDefined();
      expect(response?.status, from).toBe(301);
      expect(response?.headers.get("location"), from).toBe(`https://signaturekit.dev${to}`);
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
