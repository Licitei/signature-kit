import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ContentNode } from "./content";
import { parseContent } from "./content-compile";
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

const contentRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../content");

const contentFiles = readdirSync(contentRoot, { recursive: true, encoding: "utf8" }).filter(
  (file) => file.endsWith(".mdx"),
);

const internalLinks = () =>
  contentFiles.flatMap((source) =>
    linkTargets(parseContent(readFileSync(path.join(contentRoot, source), "utf8")).nodes)
      .filter((target) => target.startsWith("/") && !target.startsWith("//"))
      .map((target) => ({ source, target: new URL(target, "https://example.com").pathname })),
  );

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
