import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectRustZeroDepsDiagnostics } from "../src/rust-zero-deps";

const temporaryRoots: string[] = [];

const writeCrateManifests = async (
  manifests: Readonly<Record<string, string>>,
): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "signature-kit-rust-zero-deps-"));
  temporaryRoots.push(root);
  for (const [relativePath, content] of Object.entries(manifests)) {
    const fullPath = join(root, relativePath);
    const parent = fullPath.slice(0, fullPath.lastIndexOf("/"));
    await mkdir(parent, { recursive: true });
    await writeFile(fullPath, content);
  }
  return root;
};

afterEach(async () => {
  for (const root of temporaryRoots) {
    await rm(root, { recursive: true, force: true });
  }
  temporaryRoots.length = 0;
});

describe("Rust zero-dependency guard", () => {
  it("accepts every runtime crate in the current repository", () => {
    expect(collectRustZeroDepsDiagnostics()).toEqual([]);
  });

  it("accepts empty, path-only, optional path, dotted path, subtable path, and dev-dependencies", async () => {
    const root = await writeCrateManifests({
      "crates/alpha/Cargo.toml": [
        "[package]",
        'name = "alpha"',
        "",
        "[dependencies]",
        'beta = { path = "../beta", optional = true, default-features = false }',
        'gamma.path = "../gamma"',
        "",
        "[dependencies.delta]",
        'path = "../delta"',
        "",
        "[dev-dependencies]",
        'proptest = { version = "1", default-features = false }',
        "",
      ].join("\n"),
      "crates/alpha/fuzz/Cargo.toml": [
        "[package]",
        'name = "alpha-fuzz"',
        "",
        "[dependencies]",
        'libfuzzer-sys = "0.4"',
        "",
      ].join("\n"),
      "crates/beta/Cargo.toml": ["[package]", 'name = "beta"', "", "[dependencies]", ""].join("\n"),
    });
    expect(collectRustZeroDepsDiagnostics(root)).toEqual([]);
  });

  it.each([
    ["a version-string crates.io dependency", ["[dependencies]", 'serde = "1.0"'].join("\n")],
    [
      "an inline table crates.io dependency",
      ["[dependencies]", 'serde = { version = "1.0", features = ["derive"] }'].join("\n"),
    ],
    [
      "a path dependency that also specifies a crates.io version",
      ["[dependencies]", 'beta = { path = "../beta", version = "0.1" }'].join("\n"),
    ],
    [
      "a git dependency",
      ["[dependencies]", 'foo = { git = "https://example.com/foo.git" }'].join("\n"),
    ],
    [
      "a workspace-inherited dependency",
      ["[dependencies]", "foo = { workspace = true }"].join("\n"),
    ],
    ["a subtable dependency without path", ["[dependencies.serde]", 'version = "1.0"'].join("\n")],
    ["a dotted-key crates.io dependency", ["[dependencies]", 'serde.version = "1.0"'].join("\n")],
    [
      "a target-scoped external runtime dependency",
      ["[target.'cfg(target_arch = \"wasm32\")'.dependencies]", 'getrandom = "0.4"'].join("\n"),
    ],
  ])("rejects %s", async (_, dependenciesBlock) => {
    const root = await writeCrateManifests({
      "crates/alpha/Cargo.toml": ["[package]", 'name = "alpha"', "", dependenciesBlock, ""].join(
        "\n",
      ),
    });
    const diagnostics = collectRustZeroDepsDiagnostics(root);
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics[0]?.path).toBe("crates/alpha/Cargo.toml");
  });

  it("rejects a missing crates directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "signature-kit-rust-zero-deps-missing-"));
    temporaryRoots.push(root);
    expect(collectRustZeroDepsDiagnostics(root)).toEqual([
      { path: "crates", message: "crates directory is missing." },
    ]);
  });
});
