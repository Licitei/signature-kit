import { afterEach, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const script = fileURLToPath(new URL("./wasm-cache.sh", import.meta.url));
const buildCachedScript = fileURLToPath(new URL("./build-wasm-cached.sh", import.meta.url));
const names = ["one.wasm", "two.wasm", "three.wasm"];
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const cache = (action: "restore" | "store", directory: string, key: string, out: string) =>
  run("bash", [script, action, directory, key, out, ...names]).then(
    () => 0,
    (error: { readonly code?: number }) => error.code ?? -1,
  );

const writer = async (root: string, label: string) => {
  const out = join(root, label);
  await mkdir(out);
  for (const name of names) await writeFile(join(out, name), Buffer.alloc(4 << 20, label));
  return out;
};

const contents = async (directory: string) =>
  Promise.all(names.map((name) => readFile(join(directory, name)).then((bytes) => bytes[0])));

it("publishes one complete entry when writers race and never restores a partial one", async () => {
  const root = await mkdtemp(join(tmpdir(), "signature-kit-wasm-cache-"));
  roots.push(root);
  const first = await writer(root, "a");
  const second = await writer(root, "b");
  for (const round of Array.from({ length: 6 }, (_, index) => index)) {
    const directory = join(root, `cache-${round}`);
    const restored = join(root, `restored-${round}`);
    expect(await cache("restore", directory, "key", restored)).toBe(1);
    const [left, right, ...reads] = await Promise.all([
      cache("store", directory, "key", first),
      cache("store", directory, "key", second),
      ...Array.from({ length: 4 }, (_, index) =>
        cache("restore", directory, "key", join(root, `read-${round}-${index}`)),
      ),
    ]);
    expect([left, right]).toEqual([0, 0]);
    for (const [index, code] of reads.entries()) {
      if (code === 0) {
        expect(new Set(await contents(join(root, `read-${round}-${index}`))).size).toBe(1);
      } else {
        expect(code).toBe(1);
      }
    }
    expect(await cache("restore", directory, "key", restored)).toBe(0);
    expect(new Set(await contents(restored)).size).toBe(1);
    expect(await readdir(directory)).toEqual(["key"]);
  }
}, 30_000);

const seedFile = async (root: string, relativePath: string, content: string) => {
  const target = join(root, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
};

const variantKeys = async (root: string): Promise<Map<string, string>> => {
  const { stdout } = await run("bash", [buildCachedScript, "--keys"], {
    env: { ...process.env, SIGNATURE_KIT_WASM_ROOT: root },
  });
  const map = new Map<string, string>();
  for (const line of stdout.trim().split("\n")) {
    const [variant, key] = line.split(" ");
    if (variant !== undefined && key !== undefined) {
      map.set(variant, key);
    }
  }
  return map;
};

const initialFiles = [
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  "crates/wasm/Cargo.toml",
  "crates/wasm/src/lib.rs",
  "crates/wasm/src/parsers.rs",
  ...["csv", "docx", "rtf", "xlsx", "xml"].flatMap((name) => [
    `crates/${name}/Cargo.toml`,
    `crates/${name}/src/lib.rs`,
  ]),
  "crates/wasm/scripts/build-wasm.sh",
  "crates/wasm/scripts/build-wasm-cached.sh",
  "crates/wasm/scripts/wasm-cache.sh",
  "crates/flate/Cargo.toml",
  "crates/flate/src/lib.rs",
  "crates/pdf/Cargo.toml",
  "crates/pdf/build.rs",
  "crates/pdf/src/lib.rs",
  "crates/pdf/data/cmap.txt",
  "crates/font/Cargo.toml",
  "crates/font/src/lib.rs",
  "crates/compose/Cargo.toml",
  "crates/compose/src/lib.rs",
  "crates/compose/data/hyph.bin",
  "crates/compose/tests/integration.rs",
  "crates/crypto/Cargo.toml",
  "crates/crypto/src/lib.rs",
  "crates/cms/Cargo.toml",
  "crates/cms/src/lib.rs",
  "crates/der/Cargo.toml",
  "crates/der/src/lib.rs",
  "crates/pkcs12/Cargo.toml",
  "crates/pkcs12/src/lib.rs",
  "crates/redact/Cargo.toml",
  "crates/redact/src/lib.rs",
  "crates/x509/Cargo.toml",
  "crates/x509/src/lib.rs",
  "crates/zip/Cargo.toml",
  "crates/zip/src/lib.rs",
  "crates/trace/Cargo.toml",
  "crates/trace/src/lib.rs",
];

it("isolates per-variant cache keys to the crates each variant depends on", async () => {
  const root = await mkdtemp(join(tmpdir(), "signature-kit-wasm-keys-"));
  roots.push(root);
  await Promise.all(initialFiles.map((file) => seedFile(root, file, `v1:${file}`)));

  const base = await variantKeys(root);
  expect(base.size).toBe(6);
  expect(new Set(base.values()).size).toBe(6);

  await seedFile(root, "crates/compose/tests/integration.rs", "v2:test-only");
  expect(await variantKeys(root)).toEqual(base);

  await seedFile(root, "crates/compose/src/lib.rs", "v2:compose");
  const afterCompose = await variantKeys(root);
  expect(afterCompose.get("signature-kit.wasm")).toBe(base.get("signature-kit.wasm"));
  expect(afterCompose.get("codecs.wasm")).toBe(base.get("codecs.wasm"));
  expect(afterCompose.get("compose.wasm")).not.toBe(base.get("compose.wasm"));
  expect(afterCompose.get("compose-art.wasm")).not.toBe(base.get("compose-art.wasm"));
  expect(afterCompose.get("signature-kit-signing.wasm")).not.toBe(
    base.get("signature-kit-signing.wasm"),
  );

  await seedFile(root, "crates/cms/src/lib.rs", "v2:cms");
  const afterCms = await variantKeys(root);
  expect(afterCms.get("codecs.wasm")).not.toBe(afterCompose.get("codecs.wasm"));
  expect(afterCms.get("signature-kit.wasm")).toBe(afterCompose.get("signature-kit.wasm"));
  expect(afterCms.get("signature-kit-signing.wasm")).toBe(
    afterCompose.get("signature-kit-signing.wasm"),
  );
  expect(afterCms.get("compose.wasm")).toBe(afterCompose.get("compose.wasm"));
  expect(afterCms.get("compose-art.wasm")).toBe(afterCompose.get("compose-art.wasm"));

  await seedFile(root, "crates/pdf/src/lib.rs", "v2:pdf");
  const afterPdf = await variantKeys(root);
  expect(afterPdf.get("codecs.wasm")).toBe(afterCms.get("codecs.wasm"));
  expect(afterPdf.get("signature-kit.wasm")).not.toBe(afterCms.get("signature-kit.wasm"));
  expect(afterPdf.get("compose.wasm")).not.toBe(afterCms.get("compose.wasm"));

  await seedFile(root, "crates/zip/src/lib.rs", "v2:zip");
  const afterZip = await variantKeys(root);
  expect(afterZip.get("signature-kit.wasm")).not.toBe(afterPdf.get("signature-kit.wasm"));
  expect(afterZip.get("signature-kit-signing.wasm")).toBe(
    afterPdf.get("signature-kit-signing.wasm"),
  );
  expect(afterZip.get("compose.wasm")).toBe(afterPdf.get("compose.wasm"));
  expect(afterZip.get("compose-art.wasm")).toBe(afterPdf.get("compose-art.wasm"));
  expect(afterZip.get("parsers.wasm")).not.toBe(afterPdf.get("parsers.wasm"));
  expect(afterZip.get("codecs.wasm")).toBe(afterPdf.get("codecs.wasm"));

  await seedFile(root, "crates/flate/src/lib.rs", "v2:flate");
  const afterFlate = await variantKeys(root);
  expect(afterFlate.get("signature-kit.wasm")).not.toBe(afterZip.get("signature-kit.wasm"));
  expect(afterFlate.get("signature-kit-signing.wasm")).not.toBe(
    afterZip.get("signature-kit-signing.wasm"),
  );
  expect(afterFlate.get("compose.wasm")).not.toBe(afterZip.get("compose.wasm"));
  expect(afterFlate.get("codecs.wasm")).toBe(afterZip.get("codecs.wasm"));
  expect(afterFlate.get("parsers.wasm")).not.toBe(afterZip.get("parsers.wasm"));
  expect(afterPdf.get("parsers.wasm")).toBe(base.get("parsers.wasm"));
  await seedFile(root, "crates/xlsx/src/lib.rs", "v2:xlsx");
  const afterXlsx = await variantKeys(root);
  await seedFile(root, "crates/wasm/src/parsers.rs", "v2:parsers");
  const afterParsers = await variantKeys(root);
  for (const [variant, key] of afterFlate) {
    if (variant === "parsers.wasm") {
      expect(afterXlsx.get(variant)).not.toBe(key);
      expect(afterParsers.get(variant)).not.toBe(afterXlsx.get(variant));
    } else expect(afterParsers.get(variant)).toBe(key);
  }

  await seedFile(root, "crates/redact/src/lib.rs", "v2:redact");
  const afterRedact = await variantKeys(root);
  for (const [variant, key] of afterParsers) {
    if (variant === "signature-kit.wasm") expect(afterRedact.get(variant)).not.toBe(key);
    else expect(afterRedact.get(variant)).toBe(key);
  }

  await seedFile(root, "crates/trace/src/lib.rs", "v2:trace");
  const afterTrace = await variantKeys(root);
  for (const [variant, key] of afterRedact) {
    expect(afterTrace.get(variant)).not.toBe(key);
  }
});

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const inlineFlag = "-Cllvm-args=-inline-threshold=100";
const expectedFlags = new Map([
  ["signature-kit-signing.wasm", inlineFlag],
  ["signature-kit.wasm", inlineFlag],
  ["compose.wasm", inlineFlag],
  ["compose-art.wasm", ""],
  ["codecs.wasm", ""],
  ["parsers.wasm", ""],
]);

const seedBuildableCrate = async (root: string) => {
  await Promise.all(initialFiles.map((file) => seedFile(root, file, "")));
  await cp(join(repository, "crates/wasm/scripts"), join(root, "crates/wasm/scripts"), {
    recursive: true,
  });
  await cp(join(repository, "rust-toolchain.toml"), join(root, "rust-toolchain.toml"));
  await seedFile(
    root,
    "Cargo.toml",
    '[workspace]\nmembers = ["crates/wasm"]\nresolver = "3"\n[profile.release]\nlto = true\npanic = "abort"\n',
  );
  await seedFile(
    root,
    "Cargo.lock",
    'version = 4\n\n[[package]]\nname = "signature-kit-wasm"\nversion = "0.0.0"\n',
  );
  await seedFile(
    root,
    "crates/wasm/Cargo.toml",
    '[package]\nname = "signature-kit-wasm"\nversion = "0.0.0"\nedition = "2024"\n[lib]\ncrate-type = ["cdylib"]\n[features]\ndefault = ["tools"]\ntools = []\nsigning = []\ncompose = []\nart = []\nparsers = []\ncodecs = []\n',
  );
  await seedFile(
    root,
    "crates/wasm/build.rs",
    `fn main() {
    let flags = std::env::var("CARGO_ENCODED_RUSTFLAGS").unwrap_or_default().replace('\\u{1f}', " ");
    println!("cargo::rerun-if-env-changed=CARGO_ENCODED_RUSTFLAGS");
    println!("cargo::rustc-env=EFFECTIVE_FLAGS=<flags:{flags}>");
}
`,
  );
  await seedFile(
    root,
    "crates/wasm/src/lib.rs",
    `#[unsafe(no_mangle)]
pub extern "C" fn effective_flags() -> *const u8 {
    env!("EFFECTIVE_FLAGS").as_ptr()
}
#[unsafe(no_mangle)]
pub extern "C" fn debug_assertions() -> *const u8 {
    if cfg!(debug_assertions) { "<assertions:on>".as_ptr() } else { "<assertions:off>".as_ptr() }
}
`,
  );
  await seedFile(root, "packages/engine/scripts/build-compose-fonts.ts", "");
  await symlink(
    join(repository, "packages/engine/node_modules"),
    join(root, "packages/engine/node_modules"),
  );
};

const ambientNames = /^(RUSTFLAGS|CARGO_(ENCODED_|BUILD_|TARGET_|PROFILE_|INCREMENTAL).*)$/;

it.each<{ readonly name: string; readonly env: NodeJS.ProcessEnv; readonly config?: string }>([
  { name: "RUSTFLAGS=-Dwarnings", env: { RUSTFLAGS: "-Dwarnings" } },
  { name: "an empty RUSTFLAGS", env: { RUSTFLAGS: "" } },
  { name: "an empty CARGO_ENCODED_RUSTFLAGS", env: { CARGO_ENCODED_RUSTFLAGS: "" } },
  {
    name: "target flags and a release profile",
    env: {
      CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS: "-Dwarnings",
      CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS: "true",
    },
  },
  {
    name: "string-valued target flags in a cargo config",
    env: {},
    config: '[target.wasm32-unknown-unknown]\nrustflags = "-Dwarnings"\n',
  },
])(
  "builds and caches the same modules with $name, whichever build fills the cache",
  async ({ env, config }) => {
    const root = await mkdtemp(join(tmpdir(), "signature-kit-wasm-flags-"));
    roots.push(root);
    await seedBuildableCrate(root);
    const clean = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !ambientNames.test(name)),
    );
    const configPath = join(root, ".cargo/config.toml");
    const build = async (cacheName: string, ambient: boolean) => {
      await rm(join(root, "packages/engine/dist"), { recursive: true, force: true });
      await rm(configPath, { force: true });
      if (ambient && config !== undefined) await seedFile(root, ".cargo/config.toml", config);
      const { stdout } = await run(
        "bash",
        [join(root, "crates/wasm/scripts/build-wasm-cached.sh")],
        {
          env: {
            ...clean,
            ...(ambient ? env : {}),
            CARGO_TARGET_DIR: join(root, `target-${cacheName}`),
            SIGNATURE_KIT_WASM_CACHE: join(root, cacheName),
          },
        },
      );
      const modules = await Promise.all(
        [...expectedFlags.keys()].map(async (name) => {
          const bytes = await readFile(join(root, "packages/engine/dist/wasm", name));
          return [name, bytes.toString("latin1")] as const;
        }),
      );
      return { stdout, modules: new Map(modules) };
    };

    const ambientFirst = await build("ambient-first", true);
    const cleanAfter = await build("ambient-first", false);
    const cleanFirst = await build("clean-first", false);
    const ambientAfter = await build("clean-first", true);

    expect(cleanAfter.stdout).toContain("(6/6 hit)");
    expect(ambientAfter.stdout).toContain("(6/6 hit)");
    for (const [name, flags] of expectedFlags) {
      for (const { modules } of [ambientFirst, cleanAfter, cleanFirst, ambientAfter]) {
        expect(modules.get(name)).toContain(`<flags:${flags}>`);
        expect(modules.get(name)).toContain("<assertions:off>");
      }
      expect(ambientFirst.modules.get(name)).toBe(cleanFirst.modules.get(name));
    }
  },
  120_000,
);
