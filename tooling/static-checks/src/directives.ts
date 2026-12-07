import * as ts from "typescript";
import { directiveScopes } from "./config";
import type { DirectiveKind } from "./config";

export type Directive = {
  readonly kind: string;
  readonly reason: string;
  readonly startLine: number;
  readonly endLine: number;
};

const directivePattern = /\[allow-([a-z-]+)(?::([^\]]*))?\]/g;
const directiveCache = new WeakMap<ts.SourceFile, readonly Directive[]>();

const isDirectiveKind = (kind: string): kind is DirectiveKind =>
  Object.hasOwn(directiveScopes, kind);

const commentRanges = (sourceFile: ts.SourceFile): readonly ts.CommentRange[] => {
  const text = sourceFile.text;
  const ranges = new Map<number, ts.CommentRange>();
  const collect = (found: readonly ts.CommentRange[] | undefined): void => {
    for (const range of found ?? []) {
      ranges.set(range.pos, range);
    }
  };
  const visit = (node: ts.Node): void => {
    collect(ts.getLeadingCommentRanges(text, node.pos));
    collect(ts.getTrailingCommentRanges(text, node.end));
    for (const child of node.getChildren(sourceFile)) {
      visit(child);
    }
  };
  visit(sourceFile);
  return [...ranges.values()];
};

export const fileDirectives = (sourceFile: ts.SourceFile): readonly Directive[] => {
  const cached = directiveCache.get(sourceFile);
  if (cached !== undefined) {
    return cached;
  }
  const directives = commentRanges(sourceFile).flatMap((range) => {
    const startLine = sourceFile.getLineAndCharacterOfPosition(range.pos).line;
    const endLine = sourceFile.getLineAndCharacterOfPosition(range.end).line;
    return [...sourceFile.text.slice(range.pos, range.end).matchAll(directivePattern)].map(
      (match) => ({
        kind: match[1] ?? "",
        reason: (match[2] ?? "").trim(),
        startLine,
        endLine,
      }),
    );
  });
  directiveCache.set(sourceFile, directives);
  return directives;
};

export const isDirectiveScope = (kind: DirectiveKind, path: string): boolean =>
  directiveScopes[kind].some((scope) =>
    scope.endsWith("/") ? path.startsWith(scope) : path === scope,
  );

export const hasDirectiveFor = (
  sourceFile: ts.SourceFile,
  path: string,
  kind: DirectiveKind,
  line: number,
): boolean =>
  isDirectiveScope(kind, path) &&
  fileDirectives(sourceFile).some(
    (directive) =>
      directive.kind === kind &&
      directive.reason.length > 0 &&
      (directive.startLine === line || directive.endLine === line - 1),
  );

export const misplacedDirectiveLines = (
  sourceFile: ts.SourceFile,
  path: string,
): ReadonlySet<number> =>
  new Set(
    fileDirectives(sourceFile)
      .filter(
        (directive) =>
          !isDirectiveKind(directive.kind) ||
          directive.reason.length === 0 ||
          !isDirectiveScope(directive.kind, path),
      )
      .map((directive) => directive.startLine),
  );
