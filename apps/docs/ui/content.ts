import { pagePath } from "./routes";
import { Effect, Schema } from "effect";
import GithubSlugger from "github-slugger";
import { toString } from "mdast-util-to-string";
import remarkGfm from "remark-gfm";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { parseDocument } from "yaml";

const sources = import.meta.glob<string>("../content/{docs,blog,changelog}/**/*.mdx", {
  eager: true,
  query: "?raw",
  import: "default",
});
const metadata = import.meta.glob<string>("../content/docs/**/meta*.json", {
  eager: true,
  query: "?raw",
  import: "default",
});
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
const Navigation = Schema.Struct({ title: Schema.String, pages: Schema.Array(Schema.String) });
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMdx);
type NativeNode = ReturnType<typeof parser.parse>["children"][number];
export type ContentNode = NativeNode;

export const parseContent = (source: string) => {
  const lines = source.split("\n");
  const start = lines[0]?.trim() === "---";
  const end = start ? lines.findIndex((line, index) => index > 0 && line.trim() === "---") : -1;
  const document = parseDocument(end < 0 ? "" : lines.slice(1, end).join("\n"));
  // [allow-run: static content is validated at the application boundary]
  const { value } = Effect.runSync(
    Schema.decodeUnknownEffect(ParsedFrontmatter)({
      valid: start && end >= 0 && document.errors.length === 0,
      value: document.errors.length === 0 ? document.toJS() : undefined,
    }).pipe(Effect.orDie),
  );
  const tree = parser.parse(lines.slice(end + 1).join("\n"));
  return { ...value, nodes: tree.children };
};

export const contentPaths = () => [
  ...new Set(
    Object.keys(sources).map((path) =>
      path.slice("../content/".length, -4).replace(/\.pt-BR$/, ""),
    ),
  ),
];

const sourcePath = (section: string, slug: string) => {
  const base = `../content/${section}/${slug || "index"}`;
  return sources[`${base}.pt-BR.mdx`] !== undefined ? `${base}.pt-BR.mdx` : `${base}.mdx`;
};

export const contentSource = (section: string, slug: string) => sources[sourcePath(section, slug)];

const parsedContent = new Map<string, ReturnType<typeof parseContent>>();
export const resolveContent = (section: string, slug: string) => {
  const path = sourcePath(section, slug);
  const cached = parsedContent.get(path);
  if (cached !== undefined) return cached;
  const source = sources[path];
  if (source === undefined) return undefined;
  const parsed = parseContent(source);
  parsedContent.set(path, parsed);
  return parsed;
};

const buildDocsNavigation = () => {
  const read = (dir: string) => {
    const raw =
      metadata[`../content/docs/${dir}meta.pt-BR.json`] ??
      metadata[`../content/docs/${dir}meta.json`];
    if (raw === undefined) return undefined;
    const parsed = Schema.decodeUnknownOption(Navigation)(JSON.parse(raw));
    return parsed._tag === "Some" ? parsed.value : undefined;
  };
  const root = read("");
  if (root === undefined) return [];
  return root.pages.flatMap((part) => {
    const group = read(`${part}/`);
    if (group !== undefined)
      return [
        {
          title: group.title,
          links: group.pages.flatMap((page) => {
            const content = resolveContent("docs", `${part}/${page}`);
            return content !== undefined
              ? [
                  {
                    title: content.title,
                    href: pagePath(`docs/${part}/${page}`),
                  },
                ]
              : [];
          }),
        },
      ];
    const content = resolveContent("docs", part);
    return content !== undefined
      ? [
          {
            title: root.title,
            links: [
              {
                title: content.title,
                href: pagePath(`docs${part === "index" ? "" : `/${part}`}`),
              },
            ],
          },
        ]
      : [];
  });
};
const docsNavigationTree = buildDocsNavigation();
export const docsNavigation = () => docsNavigationTree;

export const expressionText = (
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

const headingAnchor = (slugger: GithubSlugger, node: Extract<ContentNode, { type: "heading" }>) => {
  const children = [...(node.children ?? [])];
  const last = children.at(-1);
  const marker = last?.type === "text" ? last.value?.match(/\s*\[#([^\]\s]+)\]\s*$/) : undefined;
  if (marker !== null && marker !== undefined && last?.type === "text")
    children[children.length - 1] = { ...last, value: last.value?.slice(0, marker.index) };
  let id = marker?.[1];
  if (id !== undefined) {
    const base = id;
    let suffix = 0;
    while (Object.hasOwn(slugger.occurrences, id)) id = `${base}-${++suffix}`;
    slugger.occurrences[id] = 0;
  } else id = slugger.slug(toString({ type: "root", children }));
  return { id, children };
};

export const readingMinutes = (nodes: ReadonlyArray<ContentNode>) =>
  Math.max(
    1,
    Math.round(
      nodes
        .map((node) => toString(node))
        .join(" ")
        .split(/\s+/)
        .filter((word) => word.length > 0).length / 200,
    ),
  );

export const tableOfContents = (nodes: ContentNode[]) => {
  const slugger = new GithubSlugger();
  const entries: { id: string; title: string }[] = [];
  const visit = (list: ContentNode[]) => {
    for (const node of list) {
      if (node.type === "heading") {
        const { id, children } = headingAnchor(slugger, node);
        if (node.depth === 2) entries.push({ id, title: toString({ type: "root", children }) });
      } else if ("children" in node) visit(node.children);
    }
  };
  visit(nodes);
  return entries;
};
