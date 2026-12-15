import * as stylex from "@stylexjs/stylex";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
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

const tokenKind = (
  keywords: ReadonlySet<string>,
  [, comment, string, number, word]: RegExpExecArray,
): CodeToken["kind"] => {
  if (comment !== undefined) return "comment";
  if (string !== undefined) return "string";
  if (number !== undefined) return "number";
  return word !== undefined && keywords.has(word) ? "keyword" : "plain";
};

export const tokenizeCode = (source: string, language: string): ReadonlyArray<CodeToken> => {
  const family = families[languageFamily[language] ?? ""];
  if (family === undefined) return [{ kind: "plain", text: source }];
  const matches = Array.from(source.matchAll(family.pattern));
  const matchEnd = (match: RegExpExecArray | undefined) =>
    match === undefined ? 0 : match.index + match[0].length;
  const tokens = matches.flatMap((match, position): ReadonlyArray<CodeToken> => [
    { kind: "plain", text: source.slice(matchEnd(matches[position - 1]), match.index) },
    { kind: tokenKind(family.keywords, match), text: match[0] },
  ]);
  const tail: CodeToken = { kind: "plain", text: source.slice(matchEnd(matches.at(-1))) };
  return [...tokens, tail].reduce<Array<CodeToken>>((output, token) => {
    const previous = output.at(-1);
    if (token.kind !== "plain") output.push(token);
    else if (previous?.kind === "plain") {
      output[output.length - 1] = { kind: "plain", text: previous.text + token.text };
    } else if (token.text.length > 0) output.push(token);
    return output;
  }, []);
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
  const hash = Array.from({ length: source.length }, (_, index) => source.charCodeAt(index)).reduce(
    (current, code) => (Math.imul(current, 33) ^ code) >>> 0,
    5381,
  );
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
