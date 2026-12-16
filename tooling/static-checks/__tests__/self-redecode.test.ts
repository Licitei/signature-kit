import * as ts from "typescript";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const hasDecodeCall = (source: string, schemaName: string): boolean => {
  const sourceFile = ts.createSourceFile(
    "fixture.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const visit = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "decodeUnknownEffect" &&
      node.arguments.length > 0 &&
      node.arguments[0]?.getText(sourceFile) === schemaName) ||
    ts.forEachChild(node, (child) => (visit(child) ? true : undefined)) === true;
  return visit(sourceFile);
};

describe("typed report construction", () => {
  it("does not re-decode reports built inside trusted CMS internals", () => {
    expect(
      hasDecodeCall(
        readFileSync("packages/engine/src/cms/inspect.ts", "utf8"),
        "CmsSignedDataInspectionSchema",
      ),
    ).toBe(false);
  });
});
