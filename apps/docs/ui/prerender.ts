import { homePath, pagePath, toolPaths } from "./routes";
import { articlePaths, tagPaths } from "./articles";
import { contentPaths } from "./content";

export const prerenderPaths = (): ReadonlyArray<string> => [
  homePath(),
  ...toolPaths,
  pagePath("pdf-core"),
  ...articlePaths(),
  ...tagPaths(),
  ...contentPaths()
    .filter((path) => path.startsWith("docs/"))
    .map((path) => {
      const slug = path.slice(5);
      return pagePath(slug === "index" ? "docs" : `docs/${slug}`);
    }),
];
