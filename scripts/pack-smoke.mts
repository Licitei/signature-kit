import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Effect, Schema } from "effect";

const root = resolve(import.meta.dirname, "..");
const packages = ["engine", "browser"];
const publint = join(root, "node_modules/.bin/publint");
const attw = join(root, "node_modules/.bin/attw");

const Manifest = Schema.Struct({
  name: Schema.String,
  engines: Schema.Struct({ node: Schema.Literal(">=24") }),
  exports: Schema.Record(Schema.String, Schema.Unknown),
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.Struct({ effect: Schema.String }),
});
const RootManifest = Schema.Struct({
  devDependencies: Schema.Struct({
    effect: Schema.String,
    "@effect/platform-node": Schema.String,
  }),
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

const browserProbe = `
import { Effect, Layer } from "effect";
import { createViewerController, SignatureKit } from "@signature-kit/browser";
import signatureKit from "@signature-kit/browser/vite";
assert.equal(Layer.isLayer(SignatureKit.layer()), true);
assert.equal(Effect.isEffect(createViewerController({ source: new Uint8Array() })), true);
const config = signatureKit().config();
assert.equal(config.worker.format, "es");
assert.deepEqual(config.optimizeDeps.exclude, ["@signature-kit/browser", "@signature-kit/engine"]);
console.log("constructed the packed browser kit and Vite plugin");
`;

const signingProbe = `
import { Effect, Layer, Redacted } from "effect";
import { A1Sessions, Documents, localRuntimeLayer, pdfEngineLayer, webCryptoLayer } from "@signature-kit/engine/engine";
import { PdfSignatures, pdfSignaturesLayer } from "@signature-kit/engine/pdf-signatures";
import { PdfVerification, pdfVerificationLayer } from "@signature-kit/engine/pdf-verification";
import { codecsLayer } from "@signature-kit/engine/wasm/codecs";
import { signDetachedCms, verifyDetachedCms } from "@signature-kit/engine/cades";
import { signIcpBrasilPdf } from "@signature-kit/engine/icp-brasil";
import { openA1RawSigner } from "@signature-kit/engine/a1-raw";
import { Parsers, parsersBytesLayer } from "@signature-kit/engine/parsers";
import { pdfCoreLayer } from "@signature-kit/engine/wasm/pdf-core";
import { pdfCoreBackendLayer } from "@signature-kit/engine/wasm/pdf-signing-core";
import { nodeComposeLayer } from "@signature-kit/engine/node";

const wasm = new URL(import.meta.resolve("@signature-kit/engine/signature-kit.wasm"));
const compile = async (url) => WebAssembly.compile(await readFile(url));
const parsers = parsersBytesLayer(await readFile(new URL(import.meta.resolve("@signature-kit/engine/parsers.wasm"))));
await Effect.runPromise(Parsers.use(api => Effect.gen(function* () {
  const csv = new TextEncoder().encode("a;b\\n1;2");
  const zip = yield* api.zipCreate([{ name: "items.csv", parts: [csv] }]);
  const [entry] = yield* api.zipExtract(zip);
  assert.deepEqual((yield* api.parseCsv(entry.bytes)).rows, [["1", "2"]]);
  console.log("parsed CSV from a ZIP using only parsers.wasm");
})).pipe(Effect.provide(parsers)));
const codecs = codecsLayer(Effect.promise(() => compile(new URL("codecs.wasm", wasm))));
await assert.rejects(Effect.runPromise(Effect.service(A1Sessions).pipe(
  Effect.provide(localRuntimeLayer({ a1Hash: "sha1" }).pipe(Layer.provide(Layer.merge(codecs, webCryptoLayer)))),
)), { _tag: "SchemaError", message: /a1Hash/ });
const runtime = Layer.merge(pdfSignaturesLayer, pdfVerificationLayer).pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(localRuntimeLayer()),
  Layer.provide([
    webCryptoLayer,
    pdfCoreBackendLayer.pipe(Layer.provideMerge(pdfCoreLayer(await compile(wasm)))),
    codecs,
    nodeComposeLayer,
  ]),
);
const pfx = await readFile(${JSON.stringify(join(root, "tooling/testing/fixtures/local/ecpf.p12"))});
await Effect.runPromise(Effect.gen(function* () {
  const signer = yield* openA1RawSigner({ pfx, password: Redacted.make("changeit"), hashes: ["sha1","sha256"] });
  const content = new TextEncoder().encode("<SignedInfo/>");
  for (const hash of ["sha1","sha256"]) {
    assert.equal(yield* signer.verify(content, yield* signer.sign(content, hash), hash), true);
  }
  const p7s = yield* signDetachedCms(content, {signer,policy:"AD-RB"});
  assert.equal((yield* verifyDetachedCms(content,p7s)).valid,true);
  console.log("verified raw A1 signatures from the packed engine");
}).pipe(Effect.provide(Layer.merge(codecs, webCryptoLayer))));
const pdf = await readFile(${JSON.stringify(join(root, "crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"))});
await Effect.runPromise(Effect.gen(function* () {
  const documents = yield* Documents;
  const sessions = yield* A1Sessions;
  const signatures = yield* PdfSignatures;
  const session = yield* sessions.open({ pfx: Redacted.make(pfx), password: Redacted.make("changeit") });
  const source = yield* documents.open(pdf);
  const rb = yield* signIcpBrasilPdf(source, {session,policy:"AD-RB",appearance:{kind:"none"},field:{kind:"create",name:"Policy",page:0,rect:[32,28,192,76]}});
  assert.equal((yield* (yield* PdfVerification).verify(rb)).signatures[0].integrity,"valid");
  const prepared = yield* signatures.prepare(source, {
    session,
    field: { kind: "create", name: "A1", page: 0, rect: [32, 28, 192, 76] },
    appearance: { kind: "visible" },
    policy: "icpBrasilAdRbV11",
  });
  const receipt = yield* signatures.confirm(prepared.preparationId);
  const signed = yield* documents.export(receipt.signedRevision.handle);
  const verifier = yield* PdfVerification;
  const report = yield* verifier.verify(yield* documents.open(signed));
  assert.equal(report.signatures.length, 1);
  assert.equal(report.signatures[0].integrity, "valid");
  console.log("signed PDF from the packed engine", signed.byteLength);
}).pipe(Effect.provide(runtime)));
`;

const runtimeProbe = `
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { composeDocument, Document, Page, Text } from "@signature-kit/engine/compose";
import { formatSignatureKitError, isSignatureKitError } from "@signature-kit/engine/errors";
import * as root from "@signature-kit/engine";
import { validateDocument } from "@signature-kit/engine/document-validation";
import { Effect, Layer, ManagedRuntime, Redacted, Scope, Stream } from "effect";
import { nodeEngineLayer, nodeValidationLayer } from "@signature-kit/engine/node";
import { readA1Certificate, openA1RawSigner } from "@signature-kit/engine/a1-raw";
import { signDetachedCms, verifyDetachedCms } from "@signature-kit/engine/cades";
import { markdownNodes, markdownToPdf } from "@signature-kit/engine/markdown";
import { renderView } from "@signature-kit/engine/pdf-ui";
import { extractTextWithPdf } from "@signature-kit/engine/extract-text";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { eventsLayer, SignatureKitEvents, toByteBucket } from "@signature-kit/engine/events";
const events = [];
await using runtime = ManagedRuntime.make(
  nodeEngineLayer.pipe(Layer.provideMerge(eventsLayer({ sampleRate: 1 }))),
);
await runtime.runPromise(
  Effect.gen(function* () {
    const stream = yield* SignatureKitEvents.use(({ subscribe }) => subscribe);
    yield* Effect.forkScoped(Stream.runForEach(stream, (event) => Effect.sync(() => events.push(event))));
  }).pipe(Scope.provide(runtime.scope)),
);
const pdfHeader = (bytes) => new TextDecoder().decode(bytes.subarray(0, 5));
const markdown = await runtime.runPromise(markdownToPdf(${JSON.stringify("# Edital\n\nDesconto de R$-100,00 até R$-200,00.")}));
assert.equal(pdfHeader(markdown), "%PDF-");
assert.match((await runtime.runPromise(extractTextWithPdf(markdown))).text, /R\\$-200,00/);
assert.equal(pdfHeader(await runtime.runPromise(composeDocument(Document(Page([Text("Proposta")]))))), "%PDF-");
assert.equal((await runtime.runPromise(renderView((h) => h.document(h.page(h.text("Ata")))))).pages.length, 1);
assert.equal((await runtime.runPromise(markdownNodes("Texto"))).length, 1);
const pfx = await readFile(${JSON.stringify(join(root, "tooling/testing/fixtures/local/ecpf.p12"))});
const credentials = { pfx, password: Redacted.make("changeit") };
assert.ok((await runtime.runPromise(readA1Certificate(credentials))).profile.subjectName);
const content = new TextEncoder().encode("contrato");
const signer = await runtime.runPromise(openA1RawSigner(credentials));
const cms = await runtime.runPromise(signDetachedCms(content, { signer }));
assert.equal((await runtime.runPromise(verifyDetachedCms(content,cms))).valid, true);
await assert.rejects(runtime.runPromise(readA1Certificate({ pfx, password: Redacted.make("errada") })), (error) =>
  formatSignatureKitError(error) === "Senha do certificado incorreta.");
for (let attempt = 0; attempt < 100 && !events.some((event) => event.type === "parser.parsed"); attempt++)
  await new Promise((resolve) => setTimeout(resolve, 10));
const parsed = events.find((event) => event.type === "parser.parsed");
assert.equal(parsed?.type, "parser.parsed");
assert.equal(parsed?.byteBucket, toByteBucket(markdown.byteLength));
assert.ok(typeof (await import("@signature-kit/engine/parsers")).parsersFileLayer === "object");
const core = await runtime.runPromise(Effect.service(PdfCore));
assert.equal(pdfHeader(await runtime.runPromise(core.decryptPdf(markdown, Redacted.make("")))), "%PDF-");
await assert.rejects(runtime.runPromise(core.decryptPdf(new Uint8Array([1, 2, 3]), Redacted.make(""))), isSignatureKitError);
assert.equal(root.formatSignatureKitError, formatSignatureKitError);
assert.equal(root.formatSignatureKitError(new root.LocalError({ code: "workerTimeout" }), "en-US"), "The local worker exceeded the operation deadline.");
assert.equal(pdfHeader(await runtime.runPromise(root.composeDocument(root.Document(root.Page([root.Text("Raiz")]))))), "%PDF-");
assert.ok(root.LocalRpcs.requests.has("PdfComposeDocument") && root.ToolsRpcs.requests.has("ParserParseCsv"));
assert.ok(root.LETTERHEAD_CATALOG.length > 0 && root.STAMP_CATALOG.length > 0);
const cosigned = await readFile(${JSON.stringify(join(root, "tooling/testing/fixtures/cosign/cosigned.pdf"))});
await using validation = ManagedRuntime.make(nodeValidationLayer());
const report = await validation.runPromise(validateDocument(cosigned, { mode: "offline" }));
assert.deepEqual(report.signatures.map(({ integrity }) => integrity.status), ["intact", "intact"]);
console.log("ran managed Effect services");
`;

const parsersOnlyProbe = `
import assert from "node:assert/strict";
import { Effect } from "effect";
import { nodeParsersLayer } from "@signature-kit/engine/node";
import { Parsers } from "@signature-kit/engine/parsers";
const rows = await Effect.runPromise(
  Parsers.use((api) => api.parseCsv(new TextEncoder().encode("a;b\\n1;2"))).pipe(Effect.provide(nodeParsersLayer)),
);
assert.deepEqual(rows.rows, [["1", "2"]]);
console.log("parsed CSV with nodeParsersLayer and only parsers.wasm installed");
`;

const withoutPlatformNodeProbe = `
import assert from "node:assert/strict";
import * as engine from "@signature-kit/engine";
import * as errors from "@signature-kit/engine/errors";
assert.equal(typeof engine.composeDocument, "function");
assert.equal(typeof errors.isSignatureKitError, "function");
await assert.rejects(import("@signature-kit/engine/node"), (error) => {
  assert.equal(error.code, "ERR_MODULE_NOT_FOUND");
  assert.ok(String(error.message).includes("@effect/platform-node"));
  return true;
});
console.log("imported the root entrypoint without @effect/platform-node");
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
  const { devDependencies } = yield* Effect.promise(() =>
    readFile(join(root, "package.json"), "utf8"),
  ).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(RootManifest))),
    Effect.orDie,
  );
  const effect = `effect@${devDependencies.effect}`;
  const platformNode = `@effect/platform-node@${devDependencies["@effect/platform-node"]}`;
  const specifiers: string[] = [];
  const files: string[] = [];
  for (const name of packages) {
    const cwd = join(root, "packages", name);
    const manifest = yield* Effect.promise(() => readFile(join(cwd, "package.json"), "utf8")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))),
      Effect.orDie,
    );
    assert.equal(manifest.dependencies?.["effect"], undefined, `${manifest.name} bundles effect`);
    yield* run(publint, ["--strict", "--pack", "bun"], cwd);
    const before = new Set(yield* Effect.promise(() => readdir(tarballs)));
    yield* run("bun", ["pm", "pack", "--destination", tarballs, "--quiet"], cwd);
    const tarball = (yield* Effect.promise(() => readdir(tarballs))).find(
      (file) => !before.has(file),
    );
    if (tarball === undefined) return yield* Effect.die(`bun pm pack wrote no tarball for ${name}`);
    const keys = Object.keys(manifest.exports);
    const assets = keys.filter((key) => key.endsWith(".wasm"));
    yield* run(
      attw,
      [
        join(tarballs, tarball),
        "--profile",
        "esm-only",
        ...(assets.length === 0 ? [] : ["--exclude-entrypoints", ...assets]),
      ],
      root,
    );
    const entries = keys.map((key) =>
      key === "." ? manifest.name : `${manifest.name}/${key.slice(2)}`,
    );
    specifiers.push(...entries);
    files.push(join(tarballs, tarball));
    yield* run("npm", [...install, ...files, effect, platformNode], consumer);
    yield* Effect.promise(() =>
      writeFile(
        join(consumer, "core.mjs"),
        `
import assert from "node:assert/strict";
${importProbe(entries)}
${name === "engine" ? signingProbe : browserProbe}`,
      ),
    );
    yield* run("node", ["core.mjs"], consumer);
    if (name === "engine") {
      yield* Effect.promise(() => writeFile(join(consumer, "runtime.mjs"), runtimeProbe));
      yield* run("node", ["runtime.mjs"], consumer);
      const isolated = join(directory, "parsers-only");
      yield* Effect.promise(() => mkdir(isolated, { recursive: true }));
      yield* Effect.promise(() =>
        writeFile(
          join(isolated, "package.json"),
          `${JSON.stringify({ name: "signature-kit-parsers-only", private: true, type: "module" })}\n`,
        ),
      );
      yield* run("npm", [...install, join(tarballs, tarball), effect, platformNode], isolated);
      const engineWasm = join(isolated, "node_modules/@signature-kit/engine/dist/wasm");
      for (const file of yield* Effect.promise(() => readdir(engineWasm))) {
        if (file.endsWith(".wasm") && file !== "parsers.wasm")
          yield* Effect.promise(() => rm(join(engineWasm, file)));
      }
      yield* Effect.promise(() => writeFile(join(isolated, "parsers.mjs"), parsersOnlyProbe));
      yield* run("node", ["parsers.mjs"], isolated);
      const portable = join(directory, "without-platform-node");
      yield* Effect.promise(() => mkdir(portable, { recursive: true }));
      yield* Effect.promise(() =>
        writeFile(
          join(portable, "package.json"),
          `${JSON.stringify({ name: "signature-kit-without-platform-node", private: true, type: "module" })}\n`,
        ),
      );
      yield* run("npm", [...install, join(tarballs, tarball), effect], portable);
      yield* Effect.promise(() => writeFile(join(portable, "root.mjs"), withoutPlatformNodeProbe));
      yield* run("node", ["root.mjs"], portable);
    }
  }

  const wasm = join(consumer, "node_modules/@signature-kit/engine/dist/wasm");
  const packed = new Set(yield* Effect.promise(() => readdir(wasm)));
  const engines = [
    "signature-kit.wasm",
    "signature-kit-signing.wasm",
    "compose.wasm",
    "compose-art.wasm",
    "codecs.wasm",
    "parsers.wasm",
  ];
  assert.deepEqual(
    [...packed].filter((file) => file.endsWith(".wasm")).sort(),
    [...engines].sort(),
    "the engine package must ship exactly the active WebAssembly engines",
  );
  for (const file of engines) {
    const bytes = yield* Effect.promise(() => readFile(join(wasm, file)));
    yield* Effect.promise(() => WebAssembly.compile(bytes));
    console.log("compiled", file, bytes.byteLength);
  }
  const fonts = yield* Effect.promise(() => readdir(join(root, "packages/engine/assets/fonts")));
  for (const font of fonts) {
    assert.ok(packed.has(font === "OFL.txt" ? "IBM-Plex-OFL.txt" : font), font);
  }
  const notice = "HYPHENATION-NOTICE";
  assert.deepEqual(
    yield* Effect.promise(() => readFile(join(wasm, notice))),
    yield* Effect.promise(() => readFile(join(root, "crates/compose/data", notice))),
  );

  yield* run("npm", [...install, ...files, effect], consumer);
  yield* Effect.promise(() => writeFile(join(consumer, "probe.mjs"), importProbe(specifiers)));
  yield* run("node", ["probe.mjs"], consumer);
});

await Effect.runPromise(Effect.scoped(program));
