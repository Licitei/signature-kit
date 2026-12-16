import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectWasmExportDiagnostics } from "../src/wasm-exports";

const temporaryRoots: string[] = [];

afterEach(async () => {
  for (const root of temporaryRoots) {
    await rm(root, { recursive: true, force: true });
  }
  temporaryRoots.length = 0;
});

const cargo = [
  "[package]",
  'name = "signature-kit-wasm"',
  "",
  "[features]",
  'default = ["tools"]',
  'pdf-abi = ["dep:signature-kit-pdf-core"]',
  'zip-abi = ["pdf-abi", "dep:signature-kit-zip"]',
  'signing = ["pdf-abi", "compose"]',
  'tools = ["zip-abi", "signature-kit-pdf-core/tools"]',
  'compose = ["dep:signature-kit-compose"]',
  'art = ["compose", "signature-kit-compose/art"]',
  'parsers = ["dep:signature-kit-zip"]',
  "codecs = [",
  '    "dep:signature-kit-cms",',
  "]",
  "",
  "[dependencies]",
  "",
].join("\n");

const lib = [
  "mod alloc_abi;",
  "",
  '#[cfg(feature = "pdf-abi")]',
  "mod abi;",
  "",
  '#[cfg(feature = "pdf-abi")]',
  "#[cfg(test)]",
  '#[path = "../../pdf/src/test_pdf.rs"]',
  "mod test_pdf;",
  "",
  '#[cfg(feature = "compose")]',
  "mod compose;",
  "",
  '#[cfg(feature = "parsers")]',
  "mod parsers;",
  "",
  '#[cfg(feature = "codecs")]',
  "mod codecs;",
  "",
].join("\n");

const allocRs = [
  "#[unsafe(no_mangle)]",
  'pub(crate) extern "C" fn sk_alloc(len: usize) -> *mut u8 {',
  "    todo()",
  "}",
  "",
  "#[unsafe(no_mangle)]",
  'pub(crate) unsafe extern "C" fn sk_free(data: *mut u8, len: usize) {',
  "    todo()",
  "}",
  "",
].join("\n");

const abiRs = [
  '#[cfg(feature = "tools")]',
  "/// # Safety",
  "#[unsafe(no_mangle)]",
  'pub(crate) unsafe extern "C" fn pdf_core_text(',
  "    pdf_ptr: *const u8,",
  "    pdf_len: usize,",
  ") -> *mut u8 {",
  "    todo()",
  "}",
  "",
  '#[cfg(feature = "zip-abi")]',
  "#[unsafe(no_mangle)]",
  'pub(crate) unsafe extern "C" fn pdf_core_zip_create(ptr: *const u8, len: usize) -> *mut u8 {',
  "    todo()",
  "}",
  "",
].join("\n");

const composeRs = [
  "#[unsafe(no_mangle)]",
  'pub(crate) unsafe extern "C" fn pdf_compose_run(data: *const u8, len: usize) -> *mut u8 {',
  "    todo()",
  "}",
  "",
].join("\n");

const parsersRs = [
  "#[unsafe(no_mangle)]",
  'pub(crate) unsafe extern "C" fn parsers_run(op: u32, data: *const u8, len: usize) -> *mut u8 {',
  "    todo()",
  "}",
  "",
].join("\n");

const codecsRs = [
  "#[unsafe(no_mangle)]",
  'pub(crate) extern "C" fn codecs_encode(len: usize) -> *mut u8 {',
  "    todo()",
  "}",
  "",
].join("\n");

const buildScript = [
  'case "$1" in',
  "  --tools) FEATURES=() ;;",
  "  --signing) FEATURES=(--no-default-features --features signing) ;;",
  "  --compose) FEATURES=(--no-default-features --features compose) ;;",
  "  --compose-art) FEATURES=(--no-default-features --features art) ;;",
  "  --parsers) FEATURES=(--no-default-features --features parsers) ;;",
  "  --codecs) FEATURES=(--no-default-features --features codecs) ;;",
  "esac",
  "",
].join("\n");

const abiTs = [
  "const wasmFn = <F>(arity: number, identifier: string) => Schema.declare((value): value is F => true);",
  "const optionalWasmFn = <F>(arity: number, identifier: string) => Schema.optional(wasmFn<F>(arity, identifier));",
  "export const PdfSigningExportsSchema = Schema.Struct({",
  "  memory: Schema.instanceOf(WebAssembly.Memory),",
  '  sk_alloc: wasmFn<Fn1>(1, "sk_alloc"),',
  '  sk_free: wasmFn<Fn2>(2, "sk_free"),',
  "});",
  "export const PdfCoreExportsSchema = Schema.Struct({",
  "  ...PdfSigningExportsSchema.fields,",
  '  pdf_core_text: optionalWasmFn<Fn2>(2, "pdf_core_text"),',
  '  pdf_core_zip_create: optionalWasmFn<Fn2>(2, "pdf_core_zip_create"),',
  "});",
  "",
].join("\n");

const runtimeTs = [
  "const Run = Schema.declare(",
  '  (value): value is (address: number, length: number) => number => typeof value === "function",',
  ");",
  "const ComposeExportsSchema = Schema.Struct({",
  "  memory: Schema.instanceOf(WebAssembly.Memory),",
  '  sk_alloc: wasmFn<Fn1>(1, "sk_alloc"),',
  '  sk_free: wasmFn<Fn2>(2, "sk_free"),',
  "  pdf_compose_run: Run,",
  "});",
  "",
].join("\n");

const parsersTs = [
  "const ParsersExportsSchema = Schema.Struct({",
  "  memory: Schema.instanceOf(WebAssembly.Memory),",
  '  sk_alloc: wasmFn<Fn1>(1, "sk_alloc"),',
  '  sk_free: wasmFn<Fn2>(2, "sk_free"),',
  "  parsers_run: Schema.declare(",
  "    (fn): fn is (operation: number, pointer: number, length: number) => number =>",
  '      typeof fn === "function",',
  "  ),",
  "});",
  "",
].join("\n");

const codecsTs = [
  "const Allocate = Schema.declare(",
  '  (value): value is (length: number) => number => typeof value === "function",',
  ");",
  "const CodecsExportsSchema = Schema.Struct({",
  "  memory: Schema.instanceOf(WebAssembly.Memory),",
  '  sk_alloc: wasmFn<Fn1>(1, "sk_alloc"),',
  '  sk_free: wasmFn<Fn2>(2, "sk_free"),',
  "  codecs_encode: Allocate,",
  "});",
  "",
].join("\n");

type Files = Record<string, string>;

const baseFiles: Files = {
  "crates/wasm/Cargo.toml": cargo,
  "crates/wasm/src/lib.rs": lib,
  "crates/wasm/src/alloc_abi.rs": allocRs,
  "crates/wasm/src/abi.rs": abiRs,
  "crates/wasm/src/compose.rs": composeRs,
  "crates/wasm/src/parsers.rs": parsersRs,
  "crates/wasm/src/codecs.rs": codecsRs,
  "crates/wasm/scripts/build-wasm.sh": buildScript,
  "packages/engine/src/wasm/abi.ts": abiTs,
  "packages/engine/src/composition/runtime.ts": runtimeTs,
  "packages/engine/src/wasm/parsers-runtime.ts": parsersTs,
  "packages/engine/src/wasm/codecs.ts": codecsTs,
};

const writeWorkspace = async (overrides: Files = {}): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "signature-kit-wasm-exports-"));
  temporaryRoots.push(root);
  for (const [path, source] of Object.entries({ ...baseFiles, ...overrides })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), source);
  }
  return root;
};

const messages = (root: string) => collectWasmExportDiagnostics(root).map(({ message }) => message);

describe("WASM export lockstep", () => {
  it("accepts the current repository", () => {
    expect(collectWasmExportDiagnostics()).toEqual([]);
  });

  it("accepts matching exports for every built feature", async () => {
    expect(messages(await writeWorkspace())).toEqual([]);
  });

  it("rejects a Rust export missing from the TypeScript schema", async () => {
    const root = await writeWorkspace({
      "packages/engine/src/wasm/abi.ts": abiTs.replace(
        '  pdf_core_text: optionalWasmFn<Fn2>(2, "pdf_core_text"),\n',
        "",
      ),
    });
    expect(messages(root)).toEqual([
      "pdf_core_text is exported by the tools (PdfCoreExportsSchema) module but missing from its TypeScript schema.",
    ]);
  });

  it("rejects a stale schema entry the Rust module no longer exports", async () => {
    const root = await writeWorkspace({
      "crates/wasm/src/codecs.rs": codecsRs.replace("codecs_encode", "codecs_decode"),
    });
    expect(messages(root)).toEqual([
      "codecs_decode is exported by the codecs (CodecsExportsSchema) module but missing from its TypeScript schema.",
      "codecs_encode is declared for the codecs (CodecsExportsSchema) module but Rust does not export it there.",
    ]);
  });

  it("rejects a feature-gated export declared for a module that does not build it", async () => {
    const root = await writeWorkspace({
      "packages/engine/src/wasm/abi.ts": abiTs
        .replace('  pdf_core_zip_create: optionalWasmFn<Fn2>(2, "pdf_core_zip_create"),\n', "")
        .replace(
          '  sk_alloc: wasmFn<Fn1>(1, "sk_alloc"),\n',
          '  sk_alloc: wasmFn<Fn1>(1, "sk_alloc"),\n  pdf_core_zip_create: optionalWasmFn<Fn2>(2, "pdf_core_zip_create"),\n',
        ),
    });
    expect(messages(root)).toEqual([
      "pdf_core_zip_create is declared for the signing (PdfSigningExportsSchema + ComposeExportsSchema) module but Rust does not export it there.",
    ]);
  });

  it("rejects an arity that differs from the Rust signature", async () => {
    const root = await writeWorkspace({
      "packages/engine/src/wasm/parsers-runtime.ts": parsersTs.replace("operation: number, ", ""),
    });
    expect(messages(root)).toEqual([
      "parsers_run takes 3 argument(s) in Rust but its parsers (ParsersExportsSchema) schema declares 2.",
    ]);
  });

  it("rejects a built feature without an export schema", async () => {
    const root = await writeWorkspace({
      "crates/wasm/scripts/build-wasm.sh": `${buildScript}  --extra) FEATURES=(--no-default-features --features extra) ;;\n`,
    });
    expect(messages(root)).toEqual([
      "The extra WASM module has no TypeScript export schema in the export contract.",
    ]);
  });
});
