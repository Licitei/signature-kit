import { Component } from "@effect/ui";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import type { Scope } from "effect";
import GithubSlugger from "github-slugger";
import { toString } from "mdast-util-to-string";
import type { ContentNode } from "./content";
import { expressionText } from "./content";
import { codeBlock, codeKey } from "./highlight";
import { mermaidView } from "./mermaid";
import { prose } from "./styles/prose";
import { cx } from "./styles";

const safeUrl = (url: string | undefined) => {
  const value = (url ?? "").trim();
  for (const character of url ?? "") {
    if (character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127 || character === "\\")
      return "";
  }
  return value.length > 0 &&
    !value.startsWith("//") &&
    (!/^[a-z][a-z\d+.-]*:/i.test(value) || /^(?:https?:|mailto:)/i.test(value))
    ? value
    : "";
};

const ComposePreview = Component.lazy("ComposePreview", () =>
  import("./compose-preview").then((module) => module.ComposePreview),
);
const BatchDemo = Component.lazy("BatchDemo", () =>
  import("./batch-demo").then((module) => module.BatchDemo),
);
const embeds = ["ComposePreview", "BatchDemo"];

export const renderContent = <Msg>(nodes: ContentNode[], h: Html.H<Msg>) => {
  const slugger = new GithubSlugger();
  const embedCount = new Map<string, number>();
  const embedKey = (name: string) => {
    const count = embedCount.get(name) ?? 0;
    embedCount.set(name, count + 1);
    return String(count);
  };
  const embedFallback = (result: { readonly _tag: string }) =>
    h.p
      .attr("class", cx(prose.p))
      .attr("role", "status")
      .children(
        result._tag === "Failure"
          ? "Não foi possível carregar o exemplo interativo."
          : "Carregando o exemplo interativo…",
      );
  const codeKeys = new Map<string, number>();
  const nextCodeKey = (source: string) => {
    const base = codeKey(source);
    const seen = codeKeys.get(base) ?? 0;
    codeKeys.set(base, seen + 1);
    return seen === 0 ? base : `${base}-${seen}`;
  };
  const isFlow = (node: ContentNode): boolean =>
    (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") &&
    (["Cards", "Steps", "Callout", ...embeds].includes(node.name ?? "") ||
      (node.name === "Card" && (node.children ?? []).some(containsFlow)));
  const containsFlow = (node: ContentNode): boolean =>
    isFlow(node) || ("children" in node && node.children.some(containsFlow));
  const validate = (nodes: ContentNode[], parent: string, phrasing: boolean) => {
    for (const node of nodes) {
      const component = node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement";
      if (component && node.name === "Step" && parent !== "Steps")
        throw new Error("Step requires Steps as its parent");
      if (
        component &&
        embeds.includes(node.name ?? "") &&
        (node.attributes.length > 0 || node.children.length > 0)
      )
        throw new Error(`${node.name ?? "fragment"} takes no attributes or children`);
      if (
        parent === "Steps" &&
        node.type !== "paragraph" &&
        !(node.type === "text" && node.value.trim() === "") &&
        !(component && node.name === "Step")
      )
        throw new Error("Steps accepts only Step children");
      if (phrasing && isFlow(node)) throw new Error(`Flow component in ${parent}`);
      if ("children" in node)
        validate(
          node.children,
          node.type === "paragraph" && parent === "Steps"
            ? parent
            : component
              ? (node.name ?? "fragment")
              : node.type,
          phrasing || node.type === "heading" || node.type === "tableCell",
        );
    }
  };
  validate(nodes, "root", false);
  const render = (nodes: ContentNode[]): View.Input<Msg, Scope.Scope>[] =>
    nodes.flatMap((node) => {
      if (node.type === "paragraph") {
        const split = (
          children: Extract<ContentNode, { type: "paragraph" }>["children"],
        ): { flow: boolean; nodes: Extract<ContentNode, { type: "paragraph" }>["children"] }[] => {
          const parts: {
            flow: boolean;
            nodes: Extract<ContentNode, { type: "paragraph" }>["children"];
          }[] = [];
          for (const child of children) {
            const flow = isFlow(child);
            const segments = flow
              ? [{ flow: true, nodes: [child] }]
              : child.type === "strong" ||
                  child.type === "emphasis" ||
                  child.type === "delete" ||
                  child.type === "link"
                ? split(child.children).map((part) =>
                    part.flow ? part : { flow: false, nodes: [{ ...child, children: part.nodes }] },
                  )
                : [{ flow: false, nodes: [child] }];
            for (const segment of segments) {
              const last = parts.at(-1);
              if (!segment.flow && last !== undefined && !last.flow)
                last.nodes.push(...segment.nodes);
              else parts.push(segment);
            }
          }
          return parts;
        };
        return split(node.children ?? []).flatMap((part): View.Input<Msg, Scope.Scope>[] =>
          part.flow
            ? render(part.nodes)
            : part.nodes.length > 0
              ? [h.p.attr("class", cx(prose.p)).children(...render(part.nodes))]
              : [],
        );
      }
      return [renderNode(node)];
    });
  const renderNode = (node: ContentNode): View.Input<Msg, Scope.Scope> => {
    const children =
      node.type === "table" ||
      node.type === "heading" ||
      ((node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") &&
        (node.name === "Cards" || node.name === "Steps"))
        ? []
        : node.type === "mdxJsxTextElement" &&
            ["Card", "Callout", "Step"].includes(node.name ?? "") &&
            node.children.some(containsFlow)
          ? render([{ type: "paragraph", children: node.children }])
          : render("children" in node ? node.children : []);
    switch (node.type) {
      case "text":
        return node.value ?? "";
      case "paragraph":
        return h.p.attr("class", cx(prose.p)).children(...children);
      case "heading": {
        const headingChildren = [...(node.children ?? [])];
        const last = headingChildren.at(-1);
        const marker =
          last?.type === "text" ? last.value?.match(/\s*\[#([^\]\s]+)\]\s*$/) : undefined;
        if (marker !== null && marker !== undefined && last?.type === "text")
          headingChildren[headingChildren.length - 1] = {
            ...last,
            value: last.value?.slice(0, marker.index),
          };
        let id = marker?.[1];
        if (id !== undefined) {
          const base = id;
          let suffix = 0;
          while (Object.hasOwn(slugger.occurrences, id)) id = `${base}-${++suffix}`;
          slugger.occurrences[id] = 0;
        } else id = slugger.slug(toString({ type: "root", children: headingChildren }));
        const heading = render(headingChildren);
        const style =
          node.depth === 1 ? cx(prose.h1) : node.depth === 2 ? cx(prose.h2) : cx(prose.h3);
        return h
          .el(`h${node.depth}`)
          .attr("id", id)
          .attr("class", style)
          .children(...heading);
      }
      case "strong":
        return h.strong.children(...children);
      case "emphasis":
        return h.em.children(...children);
      case "delete":
        return h.del.children(...children);
      case "inlineCode":
        return h.code.attr("class", cx(prose.inlineCode)).children(node.value ?? "");
      case "code":
        return node.lang === "mermaid"
          ? mermaidView(h, node.value ?? "", node.meta)
          : codeBlock(h, {
              label: node.meta != null && node.meta.length > 0 ? node.meta : (node.lang ?? "text"),
              source: node.value ?? "",
              language: node.lang ?? "text",
              key: nextCodeKey(`${node.lang ?? ""}\n${node.value ?? ""}`),
            });
      case "link":
        return h.a
          .attr("href", safeUrl(node.url))
          .attr("class", cx(prose.link))
          .attr("title", node.title != null && node.title.length > 0 ? node.title : undefined)
          .children(...children);
      case "image":
        return h.img.attr("src", safeUrl(node.url)).attr("alt", node.alt ?? "");
      case "list":
        return node.ordered === true
          ? h.ol
              .attr(
                "start",
                node.start != null && node.start !== 0 ? String(node.start) : undefined,
              )
              .children(...children)
          : h.ul.children(...children);
      case "listItem":
        return h.li.children(...children);
      case "blockquote":
        return h.blockquote.children(...children);
      case "thematicBreak":
        return h.hr;
      case "break":
        return h.br;
      case "table": {
        const [header, ...rows] = node.children ?? [];
        return h.table.attr("class", cx(prose.table)).children(
          h.thead.children(
            h.tr.children(
              (header?.children ?? []).map((cell) =>
                h.th
                  .attr("scope", "col")
                  .attr("class", cx(prose.cell))
                  .children(...render(cell.children ?? [])),
              ),
            ),
          ),
          h.tbody.children(
            rows.map((row) =>
              h.tr.children(
                (row.children ?? []).map((cell) =>
                  h.td.attr("class", cx(prose.cell)).children(...render(cell.children ?? [])),
                ),
              ),
            ),
          ),
        );
      }
      case "tableRow":
        return h.tr.children(...children);
      case "tableCell":
        return h.td.children(...children);
      case "mdxJsxFlowElement":
      case "mdxJsxTextElement": {
        const attr = (name: string) => {
          const entry = node.attributes.find(
            (entry) => entry.type === "mdxJsxAttribute" && entry.name === name,
          );
          return entry?.type === "mdxJsxAttribute" && typeof entry.value === "string"
            ? entry.value
            : undefined;
        };
        if (
          node.attributes.some(
            (entry) =>
              entry.type !== "mdxJsxAttribute" ||
              (entry.value !== null && typeof entry.value !== "string"),
          )
        )
          throw new Error(`Unsupported attributes on ${node.name ?? "fragment"}`);
        switch (node.name) {
          case "Cards":
            return h.div
              .attr("class", cx("cards", prose.cards))
              .children(
                ...render(
                  (node.children ?? [])
                    .flatMap((child) =>
                      child.type === "paragraph" ? (child.children ?? []) : [child],
                    )
                    .filter((child) => child.type !== "text" || child.value.trim().length > 0),
                ),
              );
          case "Card": {
            const title = h.strong.children(attr("title") ?? "");
            const description = attr("description");
            const inline = node.type === "mdxJsxTextElement" && !isFlow(node);
            const body: View.Input<Msg, Scope.Scope>[] = inline
              ? [
                  title,
                  ...(description !== undefined && description.length > 0
                    ? [h.span.children(description)]
                    : []),
                  ...children,
                ]
              : [
                  title,
                  ...(description !== undefined && description.length > 0
                    ? [h.p.children(description)]
                    : []),
                  ...children,
                ];
            const href = attr("href");
            return href !== undefined && href.length > 0
              ? h.a
                  .attr("href", safeUrl(href))
                  .attr("class", cx("card", prose.card))
                  .children(...body)
              : inline
                ? h.span.attr("class", cx("card", prose.card)).children(...body)
                : h.div.attr("class", cx("card", prose.card)).children(...body);
          }
          case "Callout":
            return h.aside
              .attr("class", cx(`callout ${attr("type") ?? "info"}`, prose.callout))
              .children(
                (attr("title")?.length ?? 0) > 0 ? h.strong.children(attr("title") ?? "") : null,
                ...children,
              );
          case "Steps":
            return h.ol
              .attr("class", cx("steps", prose.steps))
              .children(
                ...render(
                  (node.children ?? [])
                    .flatMap((child) =>
                      child.type === "paragraph" ? (child.children ?? []) : [child],
                    )
                    .filter((child) => child.type !== "text" || child.value.trim().length > 0),
                ),
              );
          case "Step":
            return h.li
              .attr("class", cx(prose.step))
              .children(
                (attr("title")?.length ?? 0) > 0 ? h.h3.children(attr("title") ?? "") : null,
                ...children,
              );
          case "ComposePreview":
            return ComposePreview(h, {
              key: embedKey("ComposePreview"),
              props: {},
              fallback: embedFallback,
            });
          case "BatchDemo":
            return BatchDemo(h, {
              key: embedKey("BatchDemo"),
              props: {},
              fallback: embedFallback,
            });
          case null:
          default:
            throw new Error(`Unsupported MDX component: ${node.name ?? "fragment"}`);
        }
      }
      case "mdxTextExpression":
      case "mdxFlowExpression": {
        return expressionText(node);
      }
      case "definition":
      case "footnoteDefinition":
      case "footnoteReference":
      case "html":
      case "imageReference":
      case "linkReference":
      case "mdxjsEsm":
      case "yaml":
        throw new Error(`Unsupported content node: ${node.type}`);
    }
    throw new Error("Unhandled content node");
  };
  return render(nodes);
};
