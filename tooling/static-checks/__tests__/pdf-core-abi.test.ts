import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectPdfCoreAbiDiagnostics } from "../src/pdf-core-abi";

const temporaryRoots: string[] = [];

const writeWorkspace = async (files: {
  readonly abi: string;
  readonly decoder: string;
  readonly signingDecoder?: string;
  readonly signingPayload?: string;
  readonly zip?: string;
  readonly codecs?: string;
  readonly parsers?: string;
  readonly readme: string;
}): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "signature-kit-pdf-core-abi-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "crates/wasm/src"), { recursive: true });
  await mkdir(join(root, "crates/pdf/src"), { recursive: true });
  await mkdir(join(root, "packages/engine/src/wasm"), { recursive: true });
  await writeFile(join(root, "crates/wasm/src/abi.rs"), files.abi);
  await writeFile(join(root, "crates/pdf/src/signing.rs"), "const REQUEST_MAGIC: u32 = 11;\n");
  await writeFile(
    join(root, "packages/engine/src/wasm/signing-payload.ts"),
    files.signingPayload ?? "const REQUEST_MAGIC = 11;\n",
  );
  await writeFile(
    join(root, "crates/wasm/src/zip.rs"),
    files.zip ?? "const CREATE_FLAG_TIMESTAMP: u32 = 1 << 0;\n",
  );
  await writeFile(
    join(root, "crates/wasm/src/codecs.rs"),
    "const HEADER_LEN: usize = 8;\nconst STATUS_OK: u32 = 0;\n",
  );
  await writeFile(
    join(root, "packages/engine/src/wasm/codecs.ts"),
    files.codecs ?? "const HEADER_LEN = 8;\nconst STATUS_OK = 0;\n",
  );
  await writeFile(join(root, "crates/wasm/src/zip_payload.rs"), "");
  await writeFile(
    join(root, "crates/wasm/src/parsers.rs"),
    "const CELL_BOOL: u32 = 1;\nconst WRITE_XLSX: u32 = 8;\nconst XML_CDATA: u32 = 4;",
  );
  await writeFile(
    join(root, "packages/engine/src/wasm/parsers.ts"),
    files.parsers ?? parserDecoder,
  );
  await writeFile(join(root, "packages/engine/src/wasm/parsers-runtime.ts"), "");
  await writeFile(join(root, "packages/engine/src/wasm/parsers-zip.ts"), "");
  await writeFile(join(root, "packages/engine/src/wasm/zip.ts"), "");
  await writeFile(join(root, "crates/pdf/src/edit.rs"), "const EDIT_VERSION: u32 = 1;\n");
  await writeFile(join(root, "packages/engine/src/wasm/pdf-core.ts"), files.decoder);
  await writeFile(join(root, "packages/engine/src/wasm/pdf-wire.ts"), "");
  await writeFile(
    join(root, "packages/engine/src/wasm/pdf-signing-wire.ts"),
    files.signingDecoder ?? signingDecoder,
  );
  await writeFile(join(root, "packages/engine/README.md"), files.readme);
  return root;
};

const abi = [
  "const MAGIC: u32 = 0x4346_4450;",
  "const VERSION: u32 = 3;",
  "const FLAG_TEXT: u32 = 1;",
  "const FLAG_RUNS: u32 = 32;",
  "",
].join("\n");

const parserDecoder = "const CELL_BOOL = 1; const WRITE_XLSX = 8; const XML_CDATA = 4;";
const decoder = "const EDIT_VERSION = 1;\n";
const signingDecoder = [
  "const CREATE_FLAG_TIMESTAMP = 1;",
  "const FLAG_TEXT = 1;",
  "const FLAG_RUNS = 32;",
  "const MAGIC = 0x4346_4450;",
  "const VERSION = 3;",
  "",
].join("\n");

const readme = [
  "`flags`: bit 0 = extract text, bit 5 = split runs.",
  "",
  "### Payload (version 3)",
  "",
  "Header: `magic`, `version` (`3`).",
  "",
  "### Edit payload (version 1)",
  "",
].join("\n");

afterEach(async () => {
  for (const root of temporaryRoots) {
    await rm(root, { recursive: true, force: true });
  }
  temporaryRoots.length = 0;
});

describe("pdf-core ABI lockstep", () => {
  it("accepts the current repository", () => {
    expect(collectPdfCoreAbiDiagnostics()).toEqual([]);
  });

  it("accepts matching constants and documentation", async () => {
    const root = await writeWorkspace({ abi, decoder, readme });
    expect(collectPdfCoreAbiDiagnostics(root)).toEqual([]);
  });

  it("accepts a Rust flag written as a shift", async () => {
    const root = await writeWorkspace({ abi: abi.replace("= 32;", "= 1 << 5;"), decoder, readme });
    expect(collectPdfCoreAbiDiagnostics(root)).toEqual([]);
  });

  it.each([
    ["a mismatched signing payload magic", { signingPayload: "const REQUEST_MAGIC = 12;" }],
    ["a different ZIP flag", { zip: "const CREATE_FLAG_TIMESTAMP: u32 = 1 << 2;" }],
    ["a mismatched parser cell tag", { parsers: parserDecoder.replace("BOOL = 1", "BOOL = 2") }],
    ["a mismatched parser operation", { parsers: parserDecoder.replace("XLSX = 8", "XLSX = 9") }],
    ["an omitted XML event", { parsers: parserDecoder.replace("const XML_CDATA = 4;", "") }],
    ["an omitted codecs status", { codecs: "const HEADER_LEN = 8;" }],
    ["a different codecs header length", { codecs: "const HEADER_LEN = 12; const STATUS_OK = 0;" }],
    [
      "a signing decoder value that differs",
      { signingDecoder: signingDecoder.replace("VERSION = 3", "VERSION = 2") },
    ],
    ["a renamed Rust constant", { abi: abi.replace("FLAG_RUNS", "FLAG_SPLIT_RUNS") }],
    [
      "a constant read from edit.rs",
      { decoder: decoder.replace("EDIT_VERSION = 1", "EDIT_VERSION = 2") },
    ],
    [
      "a README version that differs",
      { readme: readme.replace("`version` (`3`)", "`version` (`2`)") },
    ],
    [
      "a README section without its version",
      {
        readme: readme.replace(
          "### Edit payload (version 1)\n",
          "### Edit payload\n\nSee (version 1).\n",
        ),
      },
    ],
    ["an undocumented flag", { readme: readme.replace(", bit 5 = split runs", "") }],
    [
      "a documented bit without a flag",
      { readme: readme.replace("split runs.", "split runs, bit 9 = ghost.") },
    ],
  ])("rejects %s", async (_, change) => {
    const root = await writeWorkspace({ abi, decoder, readme, ...change });
    expect(collectPdfCoreAbiDiagnostics(root)).not.toEqual([]);
  });

  it("rejects a missing decoder", async () => {
    const root = await writeWorkspace({ abi, decoder, readme });
    await rm(join(root, "packages/engine/src/wasm/pdf-core.ts"));
    expect(collectPdfCoreAbiDiagnostics(root)).toEqual([
      { path: "packages/engine/src/wasm/pdf-core.ts", message: "pdf-core ABI file is missing." },
    ]);
  });
});
