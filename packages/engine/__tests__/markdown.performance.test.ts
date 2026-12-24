import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { uniqueHeading } from "../src/composition/headings.js";
import { inlineMathText, markdownNodes, parseMarkdown } from "../src/markdown.js";

const repeated = (unit: string) => (size: number) => unit.repeat(Math.ceil(size / unit.length));
const halves = (open: string, close: string) => (size: number) =>
  repeated(open)(size / 2) + repeated(close)(size / 2);

const patterns: Readonly<Record<string, (size: number) => string>> = {
  dollars: repeated("$a "),
  closedByCurrency: repeated("$a $5 "),
  backticks: repeated("`a ``b ```c "),
  linkTrail: (size) => `http://a${".".repeat(size)}-`,
  spaces: (size) => `a${" ".repeat(size)}b\nc`,
  destinations: repeated("[a](b"),
  angleDestinations: repeated("[a](<b"),
  titles: repeated("[a](b (x"),
  lateTitle: (size) => `${repeated("[a](b (x")(size)}) `,
  bareLinks: repeated("www.-("),
  bareLinkTails: (size) => halves("www.a(", "..)")(size),
  imagesThenLinks: halves("![", "[a](b)"),
  nestedBrackets: halves("[", "]"),
  nestedReferences: (size) => `[id]: /foo\n\n${halves("[", "]")(size)}`,
  siblingImages: repeated("![a](b)"),
  headingSpaces: (size) => `# a${" ".repeat(size)}z`,
  headingTabs: (size) => `# a${"\t".repeat(size)}z`,
  headingHashes: (size) => `# a${" #".repeat(size / 2)}z`,
  tableDelimiterSpaces: (size) => `a|b\n-|-${" ".repeat(size)}z`,
  fenceBeforeLineSeparator: (size) => `${"`".repeat(size)}\u2028a`,
  definitions: repeated("[a]: b\n"),
  escapedBackticks: (size) => {
    const runs = Array.from(
      { length: Math.floor(Math.sqrt(size / 3)) },
      (_, index) => `\\${"`".repeat(2 * index + 4)}z`,
    ).join("");
    return runs + repeated("`a")(size - runs.length);
  },
};

const compiled: Readonly<Record<string, (size: number) => string>> = {
  fragmentReferences: (size) => `[a]: #${".".repeat(size / 2)}a\n\n${repeated("[a] ")(size / 2)}`,
  linkReferences: (size) =>
    `[a]: https://example.com/${"a".repeat(size / 2)}\n\n${repeated("[a] ")(size / 2)}`,
  missingImages: (size) =>
    `[a]: data:image/png;base64,${"A".repeat(size / 2)}\n\n${repeated("![][a] ")(size / 2)}`,
};

const formulas: Readonly<Record<string, (size: number) => string>> = {
  groups: halves("{", "}"),
  openGroups: repeated("{"),
  scripts: repeated("^{"),
  fractions: repeated("\\frac{a}"),
  roots: repeated("\\sqrt["),
};

const fastest = (run: () => unknown) =>
  Math.min(
    ...Array.from({ length: 3 }, () => {
      const started = performance.now();
      run();
      return performance.now() - started;
    }),
  );

it.each(Object.entries(patterns))("parses %s in time proportional to the text", (name, make) => {
  const [small, large] = [make(12_500), make(100_000)];
  parseMarkdown(small);
  const report = {
    small: fastest(() => parseMarkdown(small)),
    large: fastest(() => parseMarkdown(large)),
  };
  console.log(`markdown-performance ${name} ${JSON.stringify(report)}`);
  expect(report.large).toBeLessThan(Math.max(report.small, 2) * 20);
});

it.each(Object.entries(compiled))("compiles %s in time proportional to the text", (_, make) => {
  const nodes = (source: string) => () =>
    Effect.runSync(markdownNodes(source, { onMissingImage: "skip" }));
  const [small, large] = [make(12_500), make(100_000)];
  nodes(small)();
  const elapsed = fastest(nodes(small));
  expect(fastest(nodes(large))).toBeLessThan(Math.max(elapsed, 2) * 20);
});

it.each(Object.entries(formulas))("reads %s in time proportional to the formula", (_, make) => {
  const [small, large] = [make(12_500), make(100_000)];
  inlineMathText(small);
  const elapsed = fastest(() => inlineMathText(small));
  expect(fastest(() => inlineMathText(large))).toBeLessThan(Math.max(elapsed, 2) * 20);
});

it("refuses tables whose short rows would grow into millions of cells", () => {
  const columns = 1_000;
  const table = `${"a|".repeat(columns)}\n${"-|".repeat(columns)}\n${"abcdefgh\n".repeat(5_000)}`;
  const parse = () => Effect.runSync(Effect.flip(markdownNodes(table)));
  expect(parse()).toMatchObject({ _tag: "ComposeError", code: "invalidDocument" });
  expect(fastest(parse)).toBeLessThan(200);
});

it("gives repeated headings ids in time proportional to their number", () => {
  const nodes = (count: number) => () => Effect.runSync(markdownNodes("# A\n".repeat(count)));
  nodes(1_000)();
  const small = fastest(nodes(1_250));
  const large = fastest(nodes(10_000));
  console.log(`markdown-performance headings ${JSON.stringify({ small, large })}`);
  expect(large).toBeLessThan(small * 20);
});

it("numbers repeated headings that share a long prefix in time proportional to their number", () => {
  const number = (count: number) => () => {
    const headings = new Map<string, number>();
    const titles = Array.from({ length: count }, (_, index) => "a".repeat(123) + (10_000 + index));
    return [...titles, ...titles].map((title) => uniqueHeading(headings, title));
  };
  expect(new Set(number(1_250)()).size).toBe(2_500);
  expect(number(12)().slice(12)).toEqual([
    ...Array.from({ length: 9 }, (_, index) => `${"a".repeat(123)}100-${index + 1}`),
    ...Array.from({ length: 3 }, (_, index) => `${"a".repeat(123)}10-${index + 10}`),
  ]);
  const small = fastest(number(1_250));
  expect(fastest(number(10_000))).toBeLessThan(Math.max(small, 2) * 20);
});
