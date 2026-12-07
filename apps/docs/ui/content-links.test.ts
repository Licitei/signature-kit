import { describe, expect, it } from "vitest";
import type { ContentNode } from "./content";
import { contentPaths, resolveContent } from "./content";
import { isKnownPath } from "./entry.server";
import { prerenderPaths } from "./prerender";

const linkTargets = (nodes: ReadonlyArray<ContentNode>): ReadonlyArray<string> =>
  nodes.flatMap((node) => [
    ...(node.type === "link" ? [node.url] : []),
    ...(node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement"
      ? node.attributes.flatMap((attribute) =>
          attribute.type === "mdxJsxAttribute" &&
          attribute.name === "href" &&
          typeof attribute.value === "string"
            ? [attribute.value]
            : [],
        )
      : []),
    ...("children" in node ? linkTargets(node.children) : []),
  ]);

const internalLinks = () =>
  contentPaths().flatMap((path) => {
    const [section, ...parts] = path.split("/");
    const page = resolveContent(section ?? "", parts.join("/"));
    return linkTargets(page?.nodes ?? [])
      .filter((target) => target.startsWith("/") && !target.startsWith("//"))
      .map((target) => ({ source: path, target: new URL(target, "https://example.com").pathname }));
  });

describe("content links", () => {
  it("finds internal links in the corpus", () => {
    expect(internalLinks().length).toBeGreaterThan(20);
  });

  it("points every internal link at a known, prerendered route", () => {
    const prerendered = new Set(prerenderPaths());
    for (const { source, target } of internalLinks()) {
      expect(isKnownPath(target), `${source} -> ${target}`).toBe(true);
      expect(
        prerendered.has(target) || target === "/blog" || target === "/changelog",
        `${source} -> ${target}`,
      ).toBe(true);
    }
  });

  it("rejects a link to a missing docs route", () => {
    expect(isKnownPath("/docs/get-started/quickstart")).toBe(false);
  });
});
