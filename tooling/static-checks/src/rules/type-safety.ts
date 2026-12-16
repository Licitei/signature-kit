import * as ts from "typescript";
import type { Check, CheckContext } from "../model";

const hasInlineImportType = (context: CheckContext): boolean => {
  const visit = (node: ts.Node): boolean =>
    (ts.isImportTypeNode(node) &&
      context.sourceFile.getLineAndCharacterOfPosition(node.getStart(context.sourceFile)).line ===
        context.lineNumber - 1) ||
    ts.forEachChild(node, (child) => (visit(child) ? true : undefined)) === true;
  return visit(context.sourceFile);
};

export const typeSafetyChecks: readonly Check[] = [
  {
    message: "Use a top-level import type declaration instead of an inline import type annotation.",
    test: hasInlineImportType,
    ignoreImportLine: true,
  },
];
