import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import { parseSourceFile } from "./source-context";

export type WasmExportDiagnostic = {
  readonly path: string;
  readonly message: string;
};

const cargoPath = "crates/wasm/Cargo.toml";
const libPath = "crates/wasm/src/lib.rs";
const buildScriptPath = "crates/wasm/scripts/build-wasm.sh";

const schemaSources = [
  { name: "PdfSigningExportsSchema", path: "packages/engine/src/wasm/abi.ts" },
  { name: "PdfCoreExportsSchema", path: "packages/engine/src/wasm/abi.ts" },
  {
    name: "ComposeExportsSchema",
    path: "packages/engine/src/composition/runtime.ts",
  },
  { name: "ParsersExportsSchema", path: "packages/engine/src/wasm/parsers-runtime.ts" },
  { name: "CodecsExportsSchema", path: "packages/engine/src/wasm/codecs.ts" },
] as const;

type SchemaName = (typeof schemaSources)[number]["name"];

const moduleSchemas: Readonly<Record<string, readonly SchemaName[]>> = {
  signing: ["PdfSigningExportsSchema", "ComposeExportsSchema"],
  tools: ["PdfCoreExportsSchema"],
  compose: ["ComposeExportsSchema"],
  art: ["ComposeExportsSchema"],
  parsers: ["ParsersExportsSchema"],
  codecs: ["CodecsExportsSchema"],
};

type Export = { readonly arity: number | undefined; readonly path: string };

const cargoFeatures = (source: string): ReadonlyMap<string, readonly string[]> => {
  const section = /^\[features\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(source)?.[1] ?? "";
  const features = new Map<string, readonly string[]>();
  for (const [, name = "", list = ""] of section.matchAll(/^([\w-]+)\s*=\s*\[([^\]]*)\]/gm)) {
    features.set(
      name,
      [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1] ?? ""),
    );
  }
  return features;
};

const enabledFeatures = (
  features: ReadonlyMap<string, readonly string[]>,
  root: string,
): ReadonlySet<string> => {
  const enabled = new Set<string>();
  const visit = (name: string) => {
    if (enabled.has(name) || !features.has(name)) return;
    enabled.add(name);
    for (const entry of features.get(name) ?? []) {
      if (!entry.startsWith("dep:") && !entry.includes("/")) visit(entry);
    }
  };
  visit(root);
  return enabled;
};

const builtFeatures = (script: string, features: ReadonlyMap<string, readonly string[]>) => {
  const built = new Set(
    [...script.matchAll(/--features ([\w-]+)/g)].map((match) => match[1] ?? ""),
  );
  if (/FEATURES=\(\)/.test(script)) {
    for (const name of features.get("default") ?? []) built.add(name);
  }
  return built;
};

const matchingParen = (text: string, open: number): number =>
  text
    .slice(open)
    .split("")
    .reduce(
      (state, char, offset) => {
        if (state.found >= 0) return state;
        const depth = state.depth + (char === "(" ? 1 : char === ")" ? -1 : 0);
        return { depth, found: char === ")" && depth === 0 ? open + offset : -1 };
      },
      { depth: 0, found: -1 },
    ).found;

const splitTopLevel = (text: string): string[] => {
  const cuts = text.split("").reduce<{ readonly depth: number; readonly cuts: number[] }>(
    (state, char, index) => {
      const depth =
        state.depth +
        (char === "(" || char === "<" || char === "[" ? 1 : 0) -
        (char === ")" || char === ">" || char === "]" ? 1 : 0);
      if (char === "," && depth === 0) state.cuts.push(index);
      return { depth, cuts: state.cuts };
    },
    { depth: 0, cuts: [] },
  ).cuts;
  return [-1, ...cuts]
    .map((cut, index) => text.slice(cut + 1, cuts[index]))
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
};

const evaluateCfg = (predicate: string, enabled: ReadonlySet<string>): boolean => {
  const trimmed = predicate.trim();
  const call = /^(any|all|not)\s*\(/.exec(trimmed);
  if (call !== null) {
    const open = trimmed.indexOf("(");
    const args = splitTopLevel(trimmed.slice(open + 1, matchingParen(trimmed, open)));
    if (call[1] === "any") return args.some((arg) => evaluateCfg(arg, enabled));
    if (call[1] === "all") return args.every((arg) => evaluateCfg(arg, enabled));
    return !evaluateCfg(args[0] ?? "", enabled);
  }
  const pair = /^([\w]+)\s*=\s*"([^"]*)"$/.exec(trimmed);
  if (pair === null) return false;
  if (pair[1] === "feature") return enabled.has(pair[2] ?? "");
  if (pair[1] === "target_arch") return pair[2] === "wasm32";
  return false;
};

const attributeBlock = (lines: readonly string[], itemLine: number): string => {
  const boundary = lines
    .slice(0, itemLine)
    .reverse()
    .findIndex((line) => {
      const previous = line.trim();
      return previous === "" || previous.endsWith("}") || previous.endsWith(";");
    });
  const start = boundary < 0 ? 0 : itemLine - boundary;
  return lines.slice(start, itemLine).join("\n");
};

const attributeCfgs = (lines: readonly string[], itemLine: number): string[] => {
  const block = attributeBlock(lines, itemLine);
  const cfgs: string[] = [];
  for (const match of block.matchAll(/#\[cfg\(/g)) {
    const open = (match.index ?? 0) + "#[cfg".length;
    cfgs.push(block.slice(open + 1, matchingParen(block, open)));
  }
  return cfgs;
};

const rustModules = (source: string): ReadonlyArray<{ name: string; cfgs: string[] }> => {
  const lines = source.split("\n");
  const modules: { name: string; cfgs: string[] }[] = [];
  lines.forEach((line, index) => {
    const declared = /^mod (\w+);$/.exec(line.trim());
    if (declared === null || line.startsWith(" ")) return;
    if (attributeBlock(lines, index).includes("#[path")) return;
    modules.push({
      name: declared[1] ?? "",
      cfgs: attributeCfgs(lines, index),
    });
  });
  return modules;
};

const rustExports = (
  path: string,
  source: string,
  diagnostics: WasmExportDiagnostic[],
): ReadonlyArray<{ name: string; arity: number; cfgs: string[] }> => {
  const lines = source.split("\n");
  const found: { name: string; arity: number; cfgs: string[] }[] = [];
  lines.forEach((line, index) => {
    if (!line.includes("#[unsafe(no_mangle)]")) return;
    if (!line.startsWith("#")) {
      diagnostics.push({
        path,
        message: `line ${index + 1}: exported functions must be top-level items.`,
      });
      return;
    }
    const rest = lines.slice(index + 1).join("\n");
    const signature = /fn (\w+)\s*\(/.exec(rest);
    if (signature === null) {
      diagnostics.push({
        path,
        message: `line ${index + 1}: no_mangle without a function.`,
      });
      return;
    }
    const open = (signature.index ?? 0) + signature[0].length - 1;
    const params = splitTopLevel(rest.slice(open + 1, matchingParen(rest, open)));
    found.push({
      name: signature[1] ?? "",
      arity: params.length,
      cfgs: attributeCfgs(lines, index),
    });
  });
  return found;
};

const declarationsOf = (sourceFile: ts.SourceFile): ReadonlyMap<string, ts.Expression> => {
  const declarations = new Map<string, ts.Expression>();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
        declarations.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  return declarations;
};

const callee = (call: ts.CallExpression): string =>
  ts.isIdentifier(call.expression)
    ? call.expression.text
    : ts.isPropertyAccessExpression(call.expression)
      ? call.expression.name.text
      : "";

const arityOf = (
  expression: ts.Expression,
  declarations: ReadonlyMap<string, ts.Expression>,
): number | undefined => {
  if (ts.isIdentifier(expression)) {
    const resolved = declarations.get(expression.text);
    return resolved === undefined ? undefined : arityOf(resolved, declarations);
  }
  if (!ts.isCallExpression(expression)) return undefined;
  const name = callee(expression);
  const [first] = expression.arguments;
  if (first === undefined) return undefined;
  if ((name === "wasmFn" || name === "optionalWasmFn") && ts.isNumericLiteral(first)) {
    return Number(first.text);
  }
  if (name === "optional") return arityOf(first, declarations);
  if (name === "declare" && (ts.isArrowFunction(first) || ts.isFunctionExpression(first))) {
    const predicate = first.type;
    if (
      predicate !== undefined &&
      ts.isTypePredicateNode(predicate) &&
      predicate.type !== undefined &&
      ts.isFunctionTypeNode(predicate.type)
    ) {
      return predicate.type.parameters.length;
    }
  }
  return undefined;
};

const schemaExports = (
  name: SchemaName,
  path: string,
  root: string,
  diagnostics: WasmExportDiagnostic[],
): ReadonlyMap<string, Export> => {
  const sourceFile = parseSourceFile(path, readFileSync(join(root, path), "utf8"));
  const declarations = declarationsOf(sourceFile);
  const entries = new Map<string, Export>();
  const collect = (schema: string) => {
    const initializer = declarations.get(schema);
    const fields =
      initializer !== undefined &&
      ts.isCallExpression(initializer) &&
      callee(initializer) === "Struct" &&
      initializer.arguments[0] !== undefined &&
      ts.isObjectLiteralExpression(initializer.arguments[0])
        ? initializer.arguments[0]
        : undefined;
    if (fields === undefined) {
      diagnostics.push({
        path,
        message: `${schema} must be a Schema.Struct object literal.`,
      });
      return;
    }
    for (const property of fields.properties) {
      if (ts.isSpreadAssignment(property)) {
        const spread = property.expression;
        if (
          ts.isPropertyAccessExpression(spread) &&
          spread.name.text === "fields" &&
          ts.isIdentifier(spread.expression)
        ) {
          collect(spread.expression.text);
        } else {
          diagnostics.push({
            path,
            message: `${schema} spreads an unsupported expression.`,
          });
        }
        continue;
      }
      if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) {
        diagnostics.push({
          path,
          message: `${schema} has an unsupported property.`,
        });
        continue;
      }
      const key = property.name.text;
      if (key === "memory") continue;
      const arity = arityOf(property.initializer, declarations);
      if (arity === undefined) {
        diagnostics.push({
          path,
          message: `${schema}.${key} must declare its arity (wasmFn(N, …) or a Schema.declare function type predicate).`,
        });
      }
      entries.set(key, { arity, path });
    }
  };
  collect(name);
  return entries;
};

export const collectWasmExportDiagnostics = (
  rootDirectory = process.cwd(),
): readonly WasmExportDiagnostic[] => {
  const required = [
    cargoPath,
    libPath,
    buildScriptPath,
    ...new Set(schemaSources.map(({ path }) => path)),
  ];
  const missing = required.filter((path) => !existsSync(join(rootDirectory, path)));
  if (missing.length > 0) {
    return missing.map((path) => ({
      path,
      message: "WASM export contract file is missing.",
    }));
  }
  const diagnostics: WasmExportDiagnostic[] = [];
  const features = cargoFeatures(readFileSync(join(rootDirectory, cargoPath), "utf8"));
  const built = builtFeatures(readFileSync(join(rootDirectory, buildScriptPath), "utf8"), features);
  for (const feature of built) {
    if (moduleSchemas[feature] === undefined) {
      diagnostics.push({
        path: buildScriptPath,
        message: `The ${feature} WASM module has no TypeScript export schema in the export contract.`,
      });
    }
  }
  for (const feature of Object.keys(moduleSchemas)) {
    if (!built.has(feature)) {
      diagnostics.push({
        path: buildScriptPath,
        message: `The export contract lists ${feature}, but no WASM module is built from it.`,
      });
    }
  }
  const modules = rustModules(readFileSync(join(rootDirectory, libPath), "utf8")).map(
    (declared) => {
      const path = `crates/wasm/src/${declared.name}.rs`;
      const source = existsSync(join(rootDirectory, path))
        ? readFileSync(join(rootDirectory, path), "utf8")
        : "";
      return {
        ...declared,
        path,
        exports: rustExports(path, source, diagnostics),
      };
    },
  );
  const schemas = new Map<SchemaName, ReadonlyMap<string, Export>>();
  for (const { name, path } of schemaSources) {
    schemas.set(name, schemaExports(name, path, rootDirectory, diagnostics));
  }

  for (const [feature, names] of Object.entries(moduleSchemas)) {
    if (!built.has(feature)) continue;
    const enabled = enabledFeatures(features, feature);
    const actual = new Map<string, { arity: number; path: string }>();
    for (const compiled of modules) {
      if (!compiled.cfgs.every((cfg) => evaluateCfg(cfg, enabled))) continue;
      for (const entry of compiled.exports) {
        if (entry.cfgs.every((cfg) => evaluateCfg(cfg, enabled))) {
          actual.set(entry.name, { arity: entry.arity, path: compiled.path });
        }
      }
    }
    const expected = new Map<string, Export>();
    for (const name of names) {
      for (const [key, value] of schemas.get(name) ?? []) expected.set(key, value);
    }
    const label = `${feature} (${names.join(" + ")})`;
    for (const [name, { arity, path }] of actual) {
      const declared = expected.get(name);
      if (declared === undefined) {
        diagnostics.push({
          path,
          message: `${name} is exported by the ${label} module but missing from its TypeScript schema.`,
        });
      } else if (declared.arity !== undefined && declared.arity !== arity) {
        diagnostics.push({
          path: declared.path,
          message: `${name} takes ${arity} argument(s) in Rust but its ${label} schema declares ${declared.arity}.`,
        });
      }
    }
    for (const [name, { path }] of expected) {
      if (!actual.has(name)) {
        diagnostics.push({
          path,
          message: `${name} is declared for the ${label} module but Rust does not export it there.`,
        });
      }
    }
  }
  return diagnostics;
};

export const runWasmExportChecks = (rootDirectory = process.cwd()): boolean => {
  const diagnostics = collectWasmExportDiagnostics(rootDirectory);
  for (const diagnostic of diagnostics) {
    console.error(`${diagnostic.path}: ${diagnostic.message}`);
  }
  if (diagnostics.length > 0) {
    console.error(
      "WASM export check failed. Keep every #[unsafe(no_mangle)] export of each built feature and its TypeScript export schema in lockstep.",
    );
  }
  return diagnostics.length > 0;
};
