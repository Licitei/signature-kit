import { pagePath } from "./routes";
import { Schema } from "effect";
import { contentPaths, resolveContent } from "./content";

export const SearchQuery = Schema.String.check(Schema.isMaxLength(200));
export const SearchResult = Schema.Struct({
  title: Schema.String,
  heading: Schema.String,
  excerpt: Schema.String,
  href: Schema.String,
});
export const SearchResults = Schema.Array(SearchResult);
const normalize = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

export const searchDocs = (
  query: string,
  pages = contentPaths().flatMap((path) => {
    if (!path.startsWith("docs/")) return [];
    const slug = path.slice(5);
    const page = resolveContent("docs", slug);
    return page === undefined ? [] : [{ slug, page }];
  }),
): typeof SearchResults.Type => {
  const decoded = Schema.decodeUnknownOption(SearchQuery)(query);
  if (decoded._tag === "None") return [];
  const terms = normalize(decoded.value)
    .trim()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  if (terms.length === 0) return [];
  const results: {
    title: string;
    heading: string;
    excerpt: string;
    href: string;
    score: number;
  }[] = [];
  for (const { slug, page } of pages) {
    const base = pagePath(
      `docs${slug === "index" ? "" : `/${slug.split("/").map(encodeURIComponent).join("/")}`}`,
    );
    const sections = page.sections.map((section) => ({
      ...section,
      href: section.id === "" ? base : `${base}#${encodeURIComponent(section.id)}`,
    }));
    for (const section of sections) {
      const title = normalize(page.title);
      const heading = normalize(section.heading);
      const body = normalize(section.text);
      if (
        !terms.every(
          (term) => title.includes(term) || heading.includes(term) || body.includes(term),
        )
      )
        continue;
      const score = terms.reduce(
        (sum, term) =>
          sum +
          (title.includes(term) ? 10 : 0) +
          (heading.includes(term) ? 5 : 0) +
          (body.includes(term) ? 1 : 0),
        0,
      );
      results.push({
        title: page.title,
        heading: section.heading,
        excerpt: section.text.trim().replace(/\s+/g, " ").slice(0, 200),
        href: section.href,
        score,
      });
    }
  }
  return results
    .sort((a, b) => b.score - a.score || a.href.localeCompare(b.href))
    .slice(0, 20)
    .map(({ score: _score, ...result }) => result);
};
