import * as ts from "typescript";
import { pureEffectFnModules } from "../config";
import type { Check, CheckContext } from "../model";

const effectFnFactories = new Set(["fn", "fnUntraced"]);
const unannotatedLines = new WeakMap<ts.SourceFile, ReadonlySet<number>>();

const isEffectFnFactory = (node: ts.Expression): boolean =>
  ts.isPropertyAccessExpression(node) &&
  ts.isIdentifier(node.expression) &&
  node.expression.text === "Effect" &&
  effectFnFactories.has(node.name.text);

const isEffectFnCall = (node: ts.Expression): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  (isEffectFnFactory(node.expression) ||
    (ts.isCallExpression(node.expression) && isEffectFnFactory(node.expression.expression)));

const unwrapExpression = (node: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isAsExpression(node) ||
  ts.isTypeAssertionExpression(node) ||
  ts.isNonNullExpression(node)
    ? unwrapExpression(node.expression)
    : node;

const hasPureAnnotation = (sourceFile: ts.SourceFile, node: ts.Node): boolean =>
  /\/\*\s*[#@]__PURE__\s*\*\//.test(sourceFile.text.slice(node.pos, node.getStart(sourceFile)));

const getUnannotatedLines = (sourceFile: ts.SourceFile): ReadonlySet<number> => {
  const cached = unannotatedLines.get(sourceFile);
  if (cached !== undefined) return cached;
  const lines = new Set(
    sourceFile.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => statement.declarationList.declarations)
      .filter((declaration) => {
        if (declaration.initializer === undefined) return false;
        const call = unwrapExpression(declaration.initializer);
        return isEffectFnCall(call) && !hasPureAnnotation(sourceFile, call);
      })
      .map(
        (declaration) =>
          sourceFile.getLineAndCharacterOfPosition(declaration.getStart(sourceFile)).line,
      ),
  );
  unannotatedLines.set(sourceFile, lines);
  return lines;
};

const hasUnannotatedEffectFn = (context: CheckContext): boolean =>
  pureEffectFnModules.includes(context.path) &&
  getUnannotatedLines(context.sourceFile).has(context.lineNumber - 1);

export const treeShakingChecks: readonly Check[] = [
  {
    message:
      "Annotate top-level Effect.fn and Effect.fnUntraced definitions in this module with /*#__PURE__*/ so bundles drop the unused ones.",
    test: hasUnannotatedEffectFn,
    ignoreImportLine: true,
  },
];
