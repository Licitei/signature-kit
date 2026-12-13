import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type RustZeroDepsDiagnostic = {
  readonly path: string;
  readonly message: string;
};

type DependencyRecord = {
  readonly name: string;
  hasPath: boolean;
  readonly forbiddenKeys: Set<string>;
  nonInlineValue: boolean;
};

const forbiddenDependencyKeys = new Set(["version", "git", "registry", "workspace"]);

const stripTomlComment = (line: string): string => {
  let quote: string | undefined;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (quote !== undefined) {
      if (quote === '"' && ch === "\\" && !escaped) {
        escaped = true;
        continue;
      }
      if (ch === quote && !escaped) {
        quote = undefined;
      }
      escaped = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, index);
    }
  }
  return line;
};

const isNonEmptyTomlString = (value: string): boolean => {
  const trimmed = value.trim();
  if (trimmed.length < 3) {
    return false;
  }
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  return (first === '"' && last === '"') || (first === "'" && last === "'");
};

const splitTopLevel = (text: string, delimiter: string): readonly string[] => {
  const parts: string[] = [];
  let quote: string | undefined;
  let escaped = false;
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (quote !== undefined) {
      if (quote === '"' && ch === "\\" && !escaped) {
        escaped = true;
        continue;
      }
      if (ch === quote && !escaped) {
        quote = undefined;
      }
      escaped = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && ch === delimiter) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
};

const braceBalance = (text: string): number => {
  let quote: string | undefined;
  let escaped = false;
  let balance = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (quote !== undefined) {
      if (quote === '"' && ch === "\\" && !escaped) {
        escaped = true;
        continue;
      }
      if (ch === quote && !escaped) {
        quote = undefined;
      }
      escaped = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "{") {
      balance += 1;
    } else if (ch === "}") {
      balance -= 1;
    }
  }
  return balance;
};

const unquoteKey = (raw: string): string => {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

const parseDependencySection = (
  header: string,
):
  | { readonly kind: "other" }
  | { readonly kind: "deps"; readonly scope: string }
  | { readonly kind: "dep-table"; readonly scope: string; readonly name: string } => {
  const segments = splitTopLevel(header, ".").map(unquoteKey);
  if (segments.length === 1 && segments[0] === "dependencies") {
    return { kind: "deps", scope: "dependencies" };
  }
  if (segments.length === 2 && segments[0] === "dependencies" && segments[1] !== undefined) {
    return { kind: "dep-table", scope: "dependencies", name: segments[1] };
  }
  if (segments.length === 3 && segments[0] === "target" && segments[2] === "dependencies") {
    return { kind: "deps", scope: `target.${segments[1] ?? ""}.dependencies` };
  }
  if (
    segments.length === 4 &&
    segments[0] === "target" &&
    segments[2] === "dependencies" &&
    segments[3] !== undefined
  ) {
    return {
      kind: "dep-table",
      scope: `target.${segments[1] ?? ""}.dependencies`,
      name: segments[3],
    };
  }
  return { kind: "other" };
};

const recordAttribute = (record: DependencyRecord, attr: string, value: string): void => {
  if (attr === "path" && isNonEmptyTomlString(value)) {
    record.hasPath = true;
  }
  if (forbiddenDependencyKeys.has(attr)) {
    record.forbiddenKeys.add(attr);
  }
};

const checkManifest = (relativePath: string, source: string): readonly RustZeroDepsDiagnostic[] => {
  const records = new Map<string, DependencyRecord>();
  const getRecord = (scope: string, name: string): DependencyRecord => {
    const key = `${scope}:${name}`;
    const existing = records.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const created: DependencyRecord = {
      name,
      hasPath: false,
      forbiddenKeys: new Set<string>(),
      nonInlineValue: false,
    };
    records.set(key, created);
    return created;
  };

  let section: ReturnType<typeof parseDependencySection> = { kind: "other" };
  let pendingLine = "";
  let pendingBraces = 0;

  for (const rawLine of source.split(/\r?\n/)) {
    const cleaned = stripTomlComment(rawLine).trim();
    if (cleaned.length === 0) {
      continue;
    }
    if (pendingBraces > 0) {
      pendingLine = `${pendingLine} ${cleaned}`;
      pendingBraces += braceBalance(cleaned);
      if (pendingBraces > 0) {
        continue;
      }
    } else if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
      const inner =
        cleaned.startsWith("[[") && cleaned.endsWith("]]")
          ? cleaned.slice(2, -2).trim()
          : cleaned.slice(1, -1).trim();
      section = parseDependencySection(inner);
      if (section.kind === "dep-table") {
        getRecord(section.scope, section.name);
      }
      continue;
    } else {
      const balance = braceBalance(cleaned);
      if (balance > 0) {
        pendingLine = cleaned;
        pendingBraces = balance;
        continue;
      }
      pendingLine = cleaned;
    }

    const statement = pendingLine;
    pendingLine = "";
    pendingBraces = 0;

    if (section.kind === "other") {
      continue;
    }
    const equalsIndex = statement.indexOf("=");
    if (equalsIndex <= 0) {
      continue;
    }
    const left = statement.slice(0, equalsIndex).trim();
    const right = statement.slice(equalsIndex + 1).trim();

    if (section.kind === "dep-table") {
      recordAttribute(getRecord(section.scope, section.name), unquoteKey(left), right);
      continue;
    }

    const keyParts = splitTopLevel(left, ".").map(unquoteKey);
    const depName = keyParts[0];
    if (depName === undefined || depName.length === 0) {
      continue;
    }
    const record = getRecord(section.scope, depName);
    if (keyParts.length >= 2 && keyParts[1] !== undefined) {
      recordAttribute(record, keyParts[1], right);
      continue;
    }

    if (right.startsWith("{") && right.endsWith("}")) {
      const body = right.slice(1, -1).trim();
      for (const pair of splitTopLevel(body, ",")) {
        const trimmedPair = pair.trim();
        if (trimmedPair.length === 0) {
          continue;
        }
        const pairEq = trimmedPair.indexOf("=");
        if (pairEq <= 0) {
          continue;
        }
        recordAttribute(
          record,
          unquoteKey(trimmedPair.slice(0, pairEq)),
          trimmedPair.slice(pairEq + 1).trim(),
        );
      }
    } else {
      record.nonInlineValue = true;
    }
  }

  const diagnostics: RustZeroDepsDiagnostic[] = [];
  for (const record of records.values()) {
    if (record.nonInlineValue || !record.hasPath || record.forbiddenKeys.size > 0) {
      const details =
        record.forbiddenKeys.size > 0
          ? ` (forbidden keys: ${[...record.forbiddenKeys].sort().join(", ")})`
          : "";
      diagnostics.push({
        path: relativePath,
        message: `Runtime dependency "${record.name}" must be path-only with no external crates.io, git, registry, or workspace dependencies${details}.`,
      });
    }
  }
  return diagnostics;
};

export const collectRustZeroDepsDiagnostics = (
  rootDirectory = process.cwd(),
): readonly RustZeroDepsDiagnostic[] => {
  const cratesDirectory = join(rootDirectory, "crates");
  if (!existsSync(cratesDirectory)) {
    return [{ path: "crates", message: "crates directory is missing." }];
  }

  const entries = readdirSync(cratesDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== "fuzz")
    .map((entry) => entry.name)
    .sort();

  const diagnostics: RustZeroDepsDiagnostic[] = [];
  for (const name of entries) {
    const relativePath = `crates/${name}/Cargo.toml`;
    const manifestPath = join(rootDirectory, relativePath);
    if (!existsSync(manifestPath)) {
      continue;
    }
    diagnostics.push(...checkManifest(relativePath, readFileSync(manifestPath, "utf8")));
  }
  return diagnostics;
};

export const runRustZeroDepsChecks = (rootDirectory = process.cwd()): boolean => {
  const diagnostics = collectRustZeroDepsDiagnostics(rootDirectory);
  for (const diagnostic of diagnostics) {
    console.error(`${diagnostic.path}: ${diagnostic.message}`);
  }
  if (diagnostics.length > 0) {
    console.error(
      "Rust zero-dependency check failed. Keep runtime [dependencies] under crates/*/Cargo.toml path-only.",
    );
  }
  return diagnostics.length > 0;
};
