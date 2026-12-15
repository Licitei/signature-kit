import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import { parseSourceFile } from "./source-context";

export type WasmTraceCatalogDiagnostic = {
  readonly path: string;
  readonly message: string;
};

const rustPath = "crates/trace/src/lib.rs";
const typescriptPath = "packages/engine/src/wasm/trace.ts";

const catalogs = [
  { rust: "Span", schema: "WasmSpanSchema", name: (words: readonly string[]) => spanName(words) },
  {
    rust: "Counter",
    schema: "WasmCounterSchema",
    name: (words: readonly string[]) => words.join("_"),
  },
] as const;

const spanName = ([domain = "", ...rest]: readonly string[]) => `${domain}.${rest.join("_")}`;

const words = (variant: string): readonly string[] =>
  (variant.match(/[A-Z][a-z0-9]*/g) ?? []).map((word) => word.toLowerCase());

const rustVariants = (
  source: string,
  name: string,
): ReadonlyArray<{ readonly variant: string; readonly id: number }> | undefined => {
  const body = new RegExp(`pub enum ${name} \\{([^}]*)\\}`).exec(source)?.[1];
  if (body === undefined) return undefined;
  return [...body.matchAll(/^\s*(\w+)\s*=\s*(\d+),?\s*$/gm)].map((match) => ({
    variant: match[1] ?? "",
    id: Number(match[2]),
  }));
};

const schemaLiterals = (sourceFile: ts.SourceFile, name: string): readonly string[] | undefined => {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name) continue;
      const initializer = declaration.initializer;
      const list =
        initializer !== undefined && ts.isCallExpression(initializer)
          ? initializer.arguments[0]
          : undefined;
      if (list === undefined || !ts.isArrayLiteralExpression(list)) return undefined;
      return list.elements.map((element) =>
        ts.isStringLiteral(element) ? element.text : "<non-literal>",
      );
    }
  }
  return undefined;
};

export const collectWasmTraceCatalogDiagnostics = (
  rootDirectory = process.cwd(),
): readonly WasmTraceCatalogDiagnostic[] => {
  const missing = [rustPath, typescriptPath].filter(
    (path) => !existsSync(join(rootDirectory, path)),
  );
  if (missing.length > 0) {
    return missing.map((path) => ({ path, message: "WASM trace catalog file is missing." }));
  }
  const rust = readFileSync(join(rootDirectory, rustPath), "utf8");
  const sourceFile = parseSourceFile(
    typescriptPath,
    readFileSync(join(rootDirectory, typescriptPath), "utf8"),
  );
  const diagnostics: WasmTraceCatalogDiagnostic[] = [];
  for (const catalog of catalogs) {
    const variants = rustVariants(rust, catalog.rust);
    const literals = schemaLiterals(sourceFile, catalog.schema);
    if (variants === undefined || literals === undefined) {
      diagnostics.push({
        path: variants === undefined ? rustPath : typescriptPath,
        message: `${catalog.rust} / ${catalog.schema} must be a Rust enum with explicit ids and a Schema.Literals array.`,
      });
      continue;
    }
    variants.forEach(({ variant, id }, index) => {
      if (id !== index + 1) {
        diagnostics.push({
          path: rustPath,
          message: `${catalog.rust}::${variant} has id ${id}; ids must run 1..n in declaration order.`,
        });
      }
      const expected = catalog.name(words(variant));
      if (literals[index] !== expected) {
        diagnostics.push({
          path: typescriptPath,
          message: `${catalog.schema}[${index}] must be "${expected}" to mirror ${catalog.rust}::${variant}.`,
        });
      }
    });
    if (literals.length !== variants.length) {
      diagnostics.push({
        path: typescriptPath,
        message: `${catalog.schema} has ${literals.length} entries but ${catalog.rust} has ${variants.length}.`,
      });
    }
  }
  return diagnostics;
};

export const runWasmTraceCatalogChecks = (rootDirectory = process.cwd()): boolean => {
  const diagnostics = collectWasmTraceCatalogDiagnostics(rootDirectory);
  for (const diagnostic of diagnostics) {
    console.error(`${diagnostic.path}: ${diagnostic.message}`);
  }
  if (diagnostics.length > 0) {
    console.error(
      "WASM trace catalog check failed. The Rust span and counter enums in crates/trace own the ids; mirror them in packages/engine/src/wasm/trace.ts.",
    );
  }
  return diagnostics.length > 0;
};
