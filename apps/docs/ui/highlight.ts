import * as stylex from "@stylexjs/stylex";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import type { Scope } from "effect";
import { CodeBlock } from "./fluid/components/code-block";
import { prose } from "./styles/prose";
import { tokens } from "./styles/tokens.stylex";
import { cx } from "./styles";

const styles = stylex.create({
  keyword: { color: tokens.teal },
  string: { color: tokens.accent },
  comment: { color: tokens.faint, fontStyle: "italic" },
  number: { color: tokens.codeNumber },
});

type TokenKind = keyof typeof styles;
export type CodeToken = { readonly kind: TokenKind | "plain"; readonly text: string };

const scriptKeywords = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "else",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "import",
  "in",
  "interface",
  "let",
  "new",
  "null",
  "of",
  "readonly",
  "return",
  "satisfies",
  "switch",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "var",
  "while",
  "yield",
]);
const shellKeywords = new Set(["bun", "bunx", "npm", "npx", "pnpm", "yarn", "cd", "export"]);
const dataKeywords = new Set(["true", "false", "null"]);

const families: Record<string, { pattern: RegExp; keywords: ReadonlySet<string> }> = {
  script: {
    pattern:
      /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|(\b\d[\d_.]*\b)|([A-Za-z_$][\w$]*)/g,
    keywords: scriptKeywords,
  },
  shell: {
    pattern:
      /((?:^|(?<=\s))#[^\n]*)|("(?:\\.|[^"\\\n])*"|'[^'\n]*')|(\b\d[\d.]*\b)|([A-Za-z_][\w-]*)/gm,
    keywords: shellKeywords,
  },
  data: {
    pattern: /(\/\/[^\n]*)|("(?:\\.|[^"\\\n])*")|(-?\b\d[\d.eE+-]*\b)|([A-Za-z_]\w*)/g,
    keywords: dataKeywords,
  },
};

const languageFamily: Record<string, string> = {
  ts: "script",
  tsx: "script",
  js: "script",
  jsx: "script",
  mjs: "script",
  typescript: "script",
  javascript: "script",
  bash: "shell",
  sh: "shell",
  shell: "shell",
  json: "data",
  jsonc: "data",
};

export const tokenizeCode = (source: string, language: string): ReadonlyArray<CodeToken> => {
  const family = families[languageFamily[language] ?? ""];
  if (family === undefined) return [{ kind: "plain", text: source }];
  const output: Array<CodeToken> = [];
  let plain = "";
  let cursor = 0;
  const push = (kind: TokenKind, text: string) => {
    if (plain.length > 0) output.push({ kind: "plain", text: plain });
    plain = "";
    output.push({ kind, text });
  };
  for (const match of source.matchAll(family.pattern)) {
    plain += source.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    const [text, comment, string, number, word] = match;
    if (comment !== undefined) push("comment", text);
    else if (string !== undefined) push("string", text);
    else if (number !== undefined) push("number", text);
    else if (word !== undefined && family.keywords.has(word)) push("keyword", text);
    else plain += text;
  }
  plain += source.slice(cursor);
  if (plain.length > 0) output.push({ kind: "plain", text: plain });
  return output;
};

export const highlightCode = <Msg>(
  h: Html.H<Msg>,
  source: string,
  language: string,
): ReadonlyArray<View.Input<Msg> | string> =>
  tokenizeCode(source, language).map((token) =>
    token.kind === "plain"
      ? token.text
      : h.span.attr("class", cx(styles[token.kind])).children(token.text),
  );

export const codeKey = (source: string) => {
  let hash = 5381;
  for (let index = 0; index < source.length; index++)
    hash = (Math.imul(hash, 33) ^ source.charCodeAt(index)) >>> 0;
  return `code-${hash.toString(36)}`;
};

export const codeBlock = <Msg>(
  h: Html.H<Msg>,
  input: { label: string; source: string; language: string; key?: string },
): View.Input<Msg, Scope.Scope> =>
  h.div.attr("class", cx(prose.codeBlock)).children(
    CodeBlock(h, {
      key: input.key ?? codeKey(`${input.label}\n${input.source}`),
      code: input.source,
      language: input.language,
      title: input.label === "" ? input.language : input.label,
      children: [
        h.pre
          .attr("class", cx(prose.pre))
          .children(
            h.code
              .attr("class", cx(`language-${input.language}`, prose.blockCode))
              .children(...highlightCode(h, input.source, input.language)),
          ),
      ],
    }),
  );
