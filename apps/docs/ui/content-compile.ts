import { Effect, Schema } from "effect";
import GithubSlugger from "github-slugger";
import { toString } from "mdast-util-to-string";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { parseDocument } from "yaml";

export const ReleaseCover = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("spans"),
    caption: Schema.String,
    package: Schema.optional(Schema.String),
    spans: Schema.Array(
      Schema.Struct({ name: Schema.String, start: Schema.Finite, width: Schema.Finite }),
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("pages"),
    caption: Schema.String,
    package: Schema.optional(Schema.String),
    total: Schema.Finite,
    selected: Schema.Array(Schema.Finite),
    code: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("metric"),
    caption: Schema.String,
    package: Schema.optional(Schema.String),
    before: Schema.String,
    after: Schema.String,
    delta: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("anchor"),
    caption: Schema.String,
    package: Schema.optional(Schema.String),
    code: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("states"),
    caption: Schema.String,
    package: Schema.optional(Schema.String),
    states: Schema.Array(Schema.String),
    code: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("bytes"),
    caption: Schema.String,
    package: Schema.optional(Schema.String),
    bytes: Schema.String,
    highlight: Schema.Tuple([Schema.Finite, Schema.Finite]),
    code: Schema.String,
  }),
]);
export type ReleaseCover = typeof ReleaseCover.Type;

const Frontmatter = Schema.Struct({
  title: Schema.String,
  description: Schema.optional(Schema.String),
  date: Schema.optional(Schema.String),
  author: Schema.optional(Schema.String),
  tags: Schema.optional(Schema.Array(Schema.String)),
  cover: Schema.optional(ReleaseCover),
  packages: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ version: Schema.String })),
  ),
});
const ParsedFrontmatter = Schema.Struct({ valid: Schema.Literal(true), value: Frontmatter });

export const TocEntry = Schema.Struct({ id: Schema.String, title: Schema.String });
export const SearchSection = Schema.Struct({
  heading: Schema.String,
  id: Schema.String,
  text: Schema.String,
});
export const ContentMeta = Schema.Struct({
  ...Frontmatter.fields,
  readingMinutes: Schema.Int,
  toc: Schema.Array(TocEntry),
  sections: Schema.Array(SearchSection),
});
export type ContentMeta = typeof ContentMeta.Type;

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMdx);
type NativeNode = ReturnType<typeof parser.parse>["children"][number];
export type ContentNode = NativeNode;

const expressionText = (
  node: Extract<ContentNode, { type: "mdxTextExpression" | "mdxFlowExpression" }>,
) => {
  const body = node.data?.estree?.body;
  if (body?.length === 0) return "";
  const expression =
    body?.length === 1 && body[0]?.type === "ExpressionStatement" ? body[0].expression : undefined;
  if (
    expression?.type === "Literal" &&
    (typeof expression.value === "string" || typeof expression.value === "number")
  )
    return String(expression.value);
  if (
    expression?.type === "Literal" &&
    (typeof expression.value === "boolean" || expression.value === null)
  )
    return "";
  throw new Error(`Unsupported MDX expression: ${node.value}`);
};

const markerPattern = /\s*\[#([^\]\s]+)\]\s*$/;

const freeMarkerId = (
  occurrences: Readonly<Record<string, number>>,
  base: string,
  suffix: number,
): string => {
  const id = suffix === 0 ? base : `${base}-${suffix}`;
  return Object.hasOwn(occurrences, id) ? freeMarkerId(occurrences, base, suffix + 1) : id;
};

const anchorHeadings = (nodes: ContentNode[]) => {
  const slugger = new GithubSlugger();
  const toc: { id: string; title: string }[] = [];
  const visit = (list: ContentNode[]) => {
    for (const node of list) {
      if (node.type === "heading") {
        const children = [...node.children];
        const last = children.at(-1);
        const marker = last?.type === "text" ? last.value.match(markerPattern) : undefined;
        if (marker !== null && marker !== undefined && last?.type === "text")
          children[children.length - 1] = { ...last, value: last.value.slice(0, marker.index) };
        const markerId = marker?.[1];
        const id =
          markerId === undefined
            ? slugger.slug(toString({ type: "root", children }))
            : freeMarkerId(slugger.occurrences, markerId, 0);
        if (markerId !== undefined) slugger.occurrences[id] = 0;
        if (node.depth === 2) toc.push({ id, title: toString({ type: "root", children }) });
        node.children = [...children, { type: "text", value: ` [#${id}]` }];
      } else if ("children" in node) visit(node.children);
    }
  };
  visit(nodes);
  return toc;
};

const resolveExpressions = (list: ContentNode[]) => {
  list.forEach((node, index) => {
    if (node.type === "mdxTextExpression" || node.type === "mdxFlowExpression")
      list[index] = { type: "text", value: expressionText(node) };
    else if ("children" in node) resolveExpressions(node.children);
  });
};

const searchSections = (nodes: ContentNode[], description: string | undefined) => {
  const sections: { heading: string; id: string; text: string }[] = [
    { heading: "", id: "", text: description ?? "" },
  ];
  const visit = (list: ContentNode[]) => {
    for (const node of list) {
      if (node.type === "heading") {
        const children = [...node.children];
        const last = children.at(-1);
        const marker = last?.type === "text" ? last.value.match(markerPattern) : undefined;
        if (marker !== null && marker !== undefined && last?.type === "text")
          children[children.length - 1] = { ...last, value: last.value.slice(0, marker.index) };
        sections.push({
          heading: toString({ type: "root", children }),
          id: marker?.[1] ?? "",
          text: "",
        });
      } else if (
        (node.type === "mdxJsxFlowElement" || node.type === "mdxJsxTextElement") &&
        (node.name === "Step" || node.name === "Card" || node.name === "Callout")
      ) {
        const attr = (name: string) => {
          const entry = node.attributes.find(
            (entry) => entry.type === "mdxJsxAttribute" && entry.name === name,
          );
          const value = entry?.type === "mdxJsxAttribute" ? entry.value : undefined;
          return typeof value === "string" ? value : "";
        };
        const section = sections.at(-1);
        if (node.name === "Step" && attr("title").length > 0 && section !== undefined)
          sections.push({ heading: attr("title"), id: section.id, text: "" });
        else if (section !== undefined)
          section.text += ` ${attr("title")} ${node.name === "Card" ? attr("description") : ""}`;
        visit(node.children);
      } else if (node.type === "text" || node.type === "inlineCode" || node.type === "code") {
        const section = sections.at(-1);
        if (section !== undefined) section.text += ` ${node.value}`;
      } else if ("children" in node) visit(node.children);
    }
  };
  visit(nodes);
  return sections;
};

const withoutSourceData = (nodes: ContentNode[]): ContentNode[] =>
  JSON.parse(
    JSON.stringify(nodes, (key, value) =>
      key === "position" || key === "data" ? undefined : value,
    ),
  );

export const parseContent = (source: string) => {
  const lines = source.split("\n");
  const start = lines[0]?.trim() === "---";
  const end = start ? lines.findIndex((line, index) => index > 0 && line.trim() === "---") : -1;
  const document = parseDocument(end < 0 ? "" : lines.slice(1, end).join("\n"));
  // [allow-run: static content is validated at the build boundary]
  const { value } = Effect.runSync(
    Schema.decodeUnknownEffect(ParsedFrontmatter)({
      valid: start && end >= 0 && document.errors.length === 0,
      value: document.errors.length === 0 ? document.toJS() : undefined,
    }).pipe(Effect.orDie),
  );
  const tree = parser.parse(lines.slice(end + 1).join("\n"));
  const readingMinutes = Math.max(
    1,
    Math.round(
      tree.children
        .map((node) => toString(node))
        .join(" ")
        .split(/\s+/)
        .filter((word) => word.length > 0).length / 200,
    ),
  );
  const toc = anchorHeadings(tree.children);
  resolveExpressions(tree.children);
  const nodes = withoutSourceData(tree.children);
  const meta: ContentMeta = {
    ...value,
    readingMinutes,
    toc,
    sections: searchSections(nodes, value.description),
  };
  return { ...meta, nodes };
};
