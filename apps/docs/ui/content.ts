import { Component } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Schema } from "effect";
import type { ContentMeta, ContentNode as CompiledNode, ReleaseCover as Cover } from "./content-compile";
import { pagePath } from "./routes";

export type ContentNode = CompiledNode;
export type ReleaseCover = Cover;

const metas = import.meta.glob<ContentMeta>("../content/{docs,blog,changelog}/**/*.mdx", {
  eager: true,
  query: "?meta",
  import: "default",
});
const bodies = import.meta.glob<ReadonlyArray<ContentNode>>(
  "../content/{docs,blog,changelog}/**/*.mdx",
  { query: "?nodes", import: "default" },
);
const metadata = import.meta.glob<string>("../content/docs/**/meta*.json", {
  eager: true,
  query: "?raw",
  import: "default",
});
const Navigation = Schema.Struct({ title: Schema.String, pages: Schema.Array(Schema.String) });

export const contentPaths = () => [
  ...new Set(
    Object.keys(metas).map((path) =>
      path.slice("../content/".length, -4).replace(/\.pt-BR$/, ""),
    ),
  ),
];

export const contentSourcePath = (section: string, slug: string) => {
  const base = `../content/${section}/${slug || "index"}`;
  return metas[`${base}.pt-BR.mdx`] !== undefined ? `${base}.pt-BR.mdx` : `${base}.mdx`;
};

export const resolveContent = (section: string, slug: string): ContentMeta | undefined =>
  metas[contentSourcePath(section, slug)];

const contentBodies = Object.fromEntries(
  Object.entries(bodies).map(([path, load]) => [
    path,
    Component.lazy("ContentBody", () =>
      Promise.all([load(), import("./content-body")]).then(([nodes, module]) =>
        module.contentBody(nodes),
      ),
    ),
  ]),
);

export const contentView = <Msg>(
  h: Html.H<Msg>,
  section: string,
  slug: string,
  options: { readonly skipLeadingHeading?: boolean } = {},
) => {
  const path = contentSourcePath(section, slug);
  const body: (typeof contentBodies)[string] | undefined = contentBodies[path];
  return body === undefined
    ? null
    : body(h, {
        key: path,
        props: { skipLeadingHeading: options.skipLeadingHeading === true },
        fallback: (result) =>
          h.div
            .attr("data-content-state", result._tag === "Failure" ? "error" : "loading")
            .attr("aria-busy", result._tag === "Failure" ? "false" : "true")
            .children(result._tag === "Failure" ? "Não foi possível carregar o conteúdo." : null),
      });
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
