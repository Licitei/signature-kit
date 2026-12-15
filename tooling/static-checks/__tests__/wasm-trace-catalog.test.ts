import { afterEach, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectWasmTraceCatalogDiagnostics } from "../src/wasm-trace-catalog";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  roots.length = 0;
});

const rust = (spans: string) =>
  [
    "pub enum Span {",
    spans,
    "}",
    "",
    "pub enum Counter {",
    "    Bytes = 1,",
    "    BytesOut = 2,",
    "}",
  ].join("\n");

const typescript = (spans: readonly string[]) =>
  [
    `export const WasmSpanSchema = Schema.Literals(${JSON.stringify(spans)});`,
    'export const WasmCounterSchema = Schema.Literals(["bytes", "bytes_out"]);',
  ].join("\n");

const seed = async (rustSource: string, typescriptSource: string) => {
  const root = await mkdtemp(join(tmpdir(), "signature-kit-trace-catalog-"));
  roots.push(root);
  for (const [path, source] of [
    ["crates/trace/src/lib.rs", rustSource],
    ["packages/engine/src/wasm/trace.ts", typescriptSource],
  ] as const) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), source);
  }
  return root;
};

it("accepts a TypeScript catalog that mirrors the Rust enums", async () => {
  const root = await seed(
    rust("    PdfOpen = 1,\n    X509PathBuild = 2,\n    Pkcs12Open = 3,"),
    typescript(["pdf.open", "x509.path_build", "pkcs12.open"]),
  );
  expect(collectWasmTraceCatalogDiagnostics(root)).toEqual([]);
});

it("rejects renamed, reordered, missing and renumbered entries", async () => {
  const renamed = await seed(rust("    PdfOpen = 1,"), typescript(["pdf.opened"]));
  expect(collectWasmTraceCatalogDiagnostics(renamed).map((entry) => entry.message)).toEqual([
    'WasmSpanSchema[0] must be "pdf.open" to mirror Span::PdfOpen.',
  ]);
  const reordered = await seed(
    rust("    PdfOpen = 1,\n    PdfXref = 2,"),
    typescript(["pdf.xref", "pdf.open"]),
  );
  expect(collectWasmTraceCatalogDiagnostics(reordered)).toHaveLength(2);
  const missing = await seed(rust("    PdfOpen = 1,\n    PdfXref = 2,"), typescript(["pdf.open"]));
  expect(collectWasmTraceCatalogDiagnostics(missing).map((entry) => entry.message)).toContain(
    "WasmSpanSchema has 1 entries but Span has 2.",
  );
  const renumbered = await seed(rust("    PdfOpen = 2,"), typescript(["pdf.open"]));
  expect(collectWasmTraceCatalogDiagnostics(renumbered).map((entry) => entry.message)).toEqual([
    "Span::PdfOpen has id 2; ids must run 1..n in declaration order.",
  ]);
});

it("rejects variants with implicit or non-decimal ids", async () => {
  const root = await seed(
    rust("    /// Opens.\n    PdfOpen = 1,\n    PdfXref,\n    PdfRepair = 0x3,"),
    typescript(["pdf.open", "pdf.xref", "pdf.repair"]),
  );
  expect(collectWasmTraceCatalogDiagnostics(root).map((entry) => entry.message)).toEqual([
    'Span declares "PdfXref"; every variant needs an explicit decimal id.',
    'Span declares "PdfRepair = 0x3"; every variant needs an explicit decimal id.',
    "WasmSpanSchema has 3 entries but Span has 1.",
  ]);
});

it("accepts the repository catalog", () => {
  expect(collectWasmTraceCatalogDiagnostics()).toEqual([]);
});
