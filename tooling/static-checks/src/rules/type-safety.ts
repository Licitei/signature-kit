import * as ts from "typescript";
import type { Check, CheckContext } from "../model";

const hasInlineImportType = (context: CheckContext): boolean => {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) {
      return;
    }
    if (
      ts.isImportTypeNode(node) &&
      context.sourceFile.getLineAndCharacterOfPosition(node.getStart(context.sourceFile)).line ===
        context.lineNumber - 1
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(context.sourceFile);
  return found;
};

export const typeSafetyChecks: readonly Check[] = [
  {
    message: "Use a top-level import type declaration instead of an inline import type annotation.",
    test: hasInlineImportType,
    ignoreImportLine: true,
  },
];
