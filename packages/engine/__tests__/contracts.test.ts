import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ComposeRpcs,
  LocalRpcs,
  ParsersRpcs,
  PdfToolsRpcs,
  SigningRpcs,
  ToolsRpcs,
  ViewerRpcs,
} from "../dist/rpc.js";

const source = fileURLToPath(new URL("../src/", import.meta.url));

const pure = new Set([
  "asn1.ts",
  "byte-input.ts",
  "certificates/config.ts",
  "cms/config.ts",
  "cnpj.ts",
  "composition/colors.ts",
  "composition/config.ts",
  "composition/images.ts",
  "composition/schemas.ts",
  "crypto/config.ts",
  "cursor.ts",
  "network-policy-error.ts",
  "parser-schemas.ts",
  "signatories.ts",
  "stamp-facts.ts",
  "tracing.ts",
  "validation/config.ts",
  "validation/report-options.ts",
  "validation/report.ts",
  "verification-link.ts",
  "vision-errors.ts",
  "wasm/config.ts",
  "wasm/integers.ts",
  "wasm/tool-schemas.ts",
]);

const runtimeImports = (file: string): ReadonlyArray<string> =>
  Array.from(
    readFileSync(file, "utf8").matchAll(
      /^(?:import|export)\s+(?!type\b)[^;]*?\bfrom\s+"(\.{1,2}\/[^"]+)\.js"/gms,
    ),
    ([, specifier = ""]) => resolve(dirname(file), `${specifier}.ts`),
  );

const closure = (entries: ReadonlyArray<string>): ReadonlySet<string> => {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    runtimeImports(file).forEach(visit);
  };
  entries.forEach(visit);
  return seen;
};

const contracts = readdirSync(join(source, "contracts")).map((name) =>
  join(source, "contracts", name),
);

describe("engine contracts", () => {
  it("load no compose, font, resource or WASM implementation modules", () => {
    const reached = [...closure(contracts)].map((file) => relative(source, file));
    const leaks = reached.filter((file) => !file.startsWith("contracts/") && !pure.has(file));
    expect(leaks).toEqual([]);
    expect(reached).toContain("contracts/rpc.ts");
  });

  it("keeps the RPC contract groups disjoint and combined", () => {
    const tags = (group: { readonly requests: ReadonlyMap<string, unknown> }) => [
      ...group.requests.keys(),
    ];
    const parts = [ViewerRpcs, ComposeRpcs, ParsersRpcs, PdfToolsRpcs].map(tags);
    const flat = parts.flat();
    expect(new Set(flat).size).toBe(flat.length);
    expect(tags(ToolsRpcs).sort()).toEqual([...flat].sort());
    expect(tags(LocalRpcs).sort()).toEqual([...tags(SigningRpcs), ...flat].sort());
    expect(tags(ParsersRpcs).every((tag) => tag.startsWith("Parser"))).toBe(true);
  });
});
