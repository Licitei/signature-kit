import type { ComposeNode, Inline, Style } from "./schemas.js";

export const Box = (children: readonly ComposeNode[], style: Style = {}): ComposeNode => ({
  kind: "view",
  style,
  children,
});

export const Stack = (children: readonly ComposeNode[], style: Style = {}): ComposeNode =>
  Box(children, { ...style, direction: "column" });

export const Row = (children: readonly ComposeNode[], style: Style = {}): ComposeNode =>
  Box(children, { ...style, direction: "row" });

export const Text = (content: Inline | readonly Inline[], style: Style = {}): ComposeNode => ({
  kind: "text",
  style,
  runs: typeof content === "string" || "kind" in content ? [content] : content,
});

export const Image = (
  bytes: Uint8Array,
  style: Style = {},
  fit: "contain" | "cover" = "contain",
): ComposeNode => ({ kind: "image", bytes, fit, style });

export const Link = (
  uri: string,
  children: readonly ComposeNode[],
  style: Style = {},
): ComposeNode => ({ kind: "link", uri, children, style });
