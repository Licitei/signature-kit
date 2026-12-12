import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Schema } from "effect";

const root = resolve(import.meta.dirname, "..");
const packages = ["engine", "browser"];
const publint = "publint@0.3.25";
const attw = "@arethetypeswrong/cli@0.18.5";

const Manifest = Schema.Struct({
  name: Schema.String,
  engines: Schema.Struct({ node: Schema.Literal(">=24") }),
  exports: Schema.Record(Schema.String, Schema.Unknown),
  peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const run = (command: string, args: ReadonlyArray<string>, cwd: string) =>
  Effect.sync(() => {
    console.log(`$ ${command} ${args.join(" ")}`);
    execFileSync(command, args, { cwd, stdio: "inherit" });
  });

const workspace = Effect.acquireRelease(
  Effect.promise(async () => {
    const parent = join(homedir(), ".cache/ci-tmp");
    await mkdir(parent, { recursive: true });
    return mkdtemp(join(parent, "signature-kit-pack-"));
  }),
  (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
);

const importProbe = (names: ReadonlyArray<string>) => `
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
for (const specifier of ${JSON.stringify(names)}) {
  if (specifier.endsWith(".wasm")) {
    const bytes = await readFile(fileURLToPath(import.meta.resolve(specifier)));
    await WebAssembly.compile(bytes);
    console.log("compiled", specifier, bytes.byteLength);
  } else {
    const module = await import(specifier);
    console.log("imported", specifier, Object.keys(module).length);
  }
}
`;

const program = Effect.gen(function* () {
  const directory = yield* workspace;
  const tarballs = join(directory, "tarballs");
  const consumer = join(directory, "consumer");
  yield* Effect.promise(() => mkdir(tarballs, { recursive: true }));
  yield* Effect.promise(() => mkdir(consumer, { recursive: true }));

  yield* Effect.promise(() =>
    writeFile(
      join(consumer, "package.json"),
      `${JSON.stringify({ name: "signature-kit-pack-smoke", private: true, type: "module" })}\n`,
    ),
  );
  const install = ["install", "--no-audit", "--no-fund", "--ignore-scripts"];
  const specifiers: string[] = [];
  const peers: string[] = [];
  for (const name of packages) {
    const cwd = join(root, "packages", name);
    const manifest = yield* Effect.promise(() => readFile(join(cwd, "package.json"), "utf8")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))),
      Effect.orDie,
    );
    yield* run("bunx", [publint, "--strict", "--pack", "bun"], cwd);
    const before = new Set(yield* Effect.promise(() => readdir(tarballs)));
    yield* run("bun", ["pm", "pack", "--destination", tarballs, "--quiet"], cwd);
    const tarball = (yield* Effect.promise(() => readdir(tarballs))).find(
      (file) => !before.has(file),
    );
    if (tarball === undefined) return yield* Effect.die(`bun pm pack wrote no tarball for ${name}`);
    const keys = Object.keys(manifest.exports);
    const assets = keys.filter((key) => key.endsWith(".wasm"));
    yield* run(
      "bunx",
      [
        attw,
        join(tarballs, tarball),
        "--profile",
        "esm-only",
        ...(assets.length === 0 ? [] : ["--exclude-entrypoints", ...assets]),
      ],
      root,
    );
    for (const [peer, range] of Object.entries(manifest.peerDependencies ?? {})) {
      const development = manifest.devDependencies?.[peer];
      peers.push(
        development?.startsWith("file:") === true
          ? resolve(cwd, development.slice("file:".length))
          : `${peer}@${range}`,
      );
    }
    const specifier = (key: string) =>
      key === "." ? manifest.name : `${manifest.name}/${key.slice(2)}`;
    if (name === "engine") {
      yield* run("npm", [...install, "--omit=peer", join(tarballs, tarball)], consumer);
      const wasm = join(consumer, "node_modules", manifest.name, "dist/wasm");
      const packed = new Set(yield* Effect.promise(() => readdir(wasm)));
      for (const file of [
        "signature-kit.wasm",
        "signature-kit-signing.wasm",
        "compose.wasm",
        "compose-full.wasm",
        "compose-art.wasm",
        "codecs.wasm",
      ]) {
        const bytes = yield* Effect.promise(() => readFile(join(wasm, file)));
        yield* Effect.promise(() => WebAssembly.compile(bytes));
        console.log("compiled", file, bytes.byteLength);
      }
      const fonts = yield* Effect.promise(() => readdir(join(cwd, "assets/fonts")));
      for (const font of fonts) {
        assert.ok(packed.has(font === "OFL.txt" ? "IBM-Plex-OFL.txt" : font), font);
      }
      const notice = "HYPHENATION-NOTICE";
      assert.deepEqual(
        yield* Effect.promise(() => readFile(join(wasm, notice))),
        yield* Effect.promise(() => readFile(join(root, "crates/compose/data", notice))),
      );
      const ui = new Set([
        "./pdf-ui",
        "./pdf-stamps",
        "./pdf-validation-report",
        "./pdf-models",
        "./pdf-letterheads",
      ]);
      const core = keys.filter((key) => !ui.has(key)).map(specifier);
      yield* Effect.promise(() =>
        writeFile(
          join(consumer, "core.mjs"),
          `
import assert from "node:assert/strict";
await assert.rejects(import("@effect/ui"), { code: "ERR_MODULE_NOT_FOUND" });
${importProbe(core)}`,
        ),
      );
      yield* run("node", ["core.mjs"], consumer);
    }
    specifiers.push(...keys.map(specifier));
  }

  const files = yield* Effect.promise(() => readdir(tarballs));
  yield* run("npm", [...install, ...files.map((file) => join(tarballs, file)), ...peers], consumer);
  yield* Effect.promise(() => writeFile(join(consumer, "probe.mjs"), importProbe(specifiers)));
  yield* run("node", ["probe.mjs"], consumer);
});

await Effect.runPromise(Effect.scoped(program));
