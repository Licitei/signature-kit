import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

const DiagnosticsSchema = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      code: Schema.String,
      severity: Schema.String,
      filename: Schema.String,
      labels: Schema.Array(Schema.Struct({ span: Schema.Struct({ line: Schema.Finite }) })),
    }),
  ),
});

const root = process.cwd();

const tsconfig = JSON.stringify({
  compilerOptions: {
    strict: true,
    target: "ES2022",
    lib: ["ES2022", "DOM"],
    module: "ESNext",
    moduleResolution: "Bundler",
    types: ["bun"],
    skipLibCheck: true,
  },
  include: ["**/*.ts"],
});

const fixtureProgram = (sources: Record<string, string>) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => mkdir(join(root, ".cache"), { recursive: true }));
    const directory = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(root, ".cache", "effect-oxlint-"))),
      (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
    );
    yield* Effect.promise(() => writeFile(join(directory, "tsconfig.json"), tsconfig));
    const files = yield* Effect.forEach(Object.entries(sources), ([name, source]) =>
      Effect.promise(async () => {
        const path = join(directory, name);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, source);
        return path;
      }),
    );
    return { directory, files };
  });

const runOxlint = (files: ReadonlyArray<string>, mode: "report" | "deny-warnings") =>
  spawnSync(
    process.execPath,
    [
      resolve(root, "node_modules/oxlint/bin/oxlint"),
      "--config",
      resolve(root, "tooling/oxc/base.json"),
      "--no-ignore",
      ...(mode === "deny-warnings" ? ["--deny-warnings"] : []),
      "--format",
      "json",
      ...files,
    ],
    { cwd: root, encoding: "utf8" },
  );

const reportedDiagnostics = (directory: string, files: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const rejected = runOxlint(files, "report");
    expect(rejected.error).toBeUndefined();
    expect(rejected.status, rejected.stderr).toBe(1);
    const report = yield* Schema.decodeUnknownEffect(DiagnosticsSchema)(
      JSON.parse(rejected.stdout),
    );
    return report.diagnostics.map(
      (diagnostic) =>
        `${diagnostic.severity} ${diagnostic.code} ${relative(directory, resolve(root, diagnostic.filename))}:${diagnostic.labels[0]?.span.line}`,
    );
  });

const expectAccepted = (files: ReadonlyArray<string>) => {
  const accepted = runOxlint(files, "deny-warnings");
  expect(accepted.error).toBeUndefined();
  expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
};

describe("Effect Oxlint integration", () => {
  it(
    "rejects floating Effects and redundant programs through the installed patched linter",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const rejected = yield* fixtureProgram({
            "fixture.ts": [
              'import { Data, Effect, Schema } from "effect";',
              "Effect.succeed(1);",
              "export const redundant = Effect.succeed(1).pipe(Effect.map(() => undefined));",
              "export const unbounded = Schema.Number;",
              "export const cast = 1 as unknown;",
              'export const constCast = ["a"] as const;',
              "export const erasedEffect = (value: any): Effect.Effect<void, any> => Effect.fail(value);",
              "export const unknownErrorEffect = (value: unknown) => Effect.fail(value);",
              'export class PlainError extends Data.TaggedError("PlainError")<{ readonly detail: any }> {}',
              "export const untypedTry = Effect.try(() => 1);",
              "export const envValue = process.env.SIGNATURE_KIT_DEMO;",
              "export const envInEffect = Effect.gen(function* () { return yield* Effect.succeed(process.env.SIGNATURE_KIT_DEMO); });",
              "export const abortInEffect = Effect.gen(function* () { const controller = new AbortController(); return yield* Effect.succeed(controller); });",
              "export const randomValue = Math.random();",
              "export const randomId = crypto.randomUUID();",
              "export const randomInEffect = Effect.sync(() => Math.random());",
              "export const randomIdInEffect = Effect.sync(() => crypto.randomUUID());",
              "",
            ].join("\n"),
          });
          const found = yield* reportedDiagnostics(rejected.directory, rejected.files);
          expect(found).toEqual(
            expect.arrayContaining([
              "error effecttsgo(floating-effect) fixture.ts:2",
              "error effecttsgo(effect-map-void) fixture.ts:3",
              "error effecttsgo(schema-number) fixture.ts:4",
              "error typescript(consistent-type-assertions) fixture.ts:5",
              "error typescript(no-explicit-any) fixture.ts:7",
              "error effecttsgo(any-unknown-in-error-context) fixture.ts:8",
              "error effecttsgo(prefer-schema-tagged-error) fixture.ts:9",
              "error effecttsgo(effect-try-without-catch) fixture.ts:10",
              "error effecttsgo(process-env) fixture.ts:11",
              "error effecttsgo(process-env-in-effect) fixture.ts:12",
              "error effecttsgo(abort-controller-in-effect) fixture.ts:13",
              "error effecttsgo(global-random) fixture.ts:14",
              "error effecttsgo(crypto-random-uuid) fixture.ts:15",
              "error effecttsgo(global-random-in-effect) fixture.ts:16",
              "error effecttsgo(crypto-random-uuid-in-effect) fixture.ts:17",
            ]),
          );
          const accepted = yield* fixtureProgram({
            "fixture.ts": [
              'import { Config, Effect, Schema } from "effect";',
              'import { SecureRandom } from "effect/crypto";',
              "export class ValidError extends Schema.TaggedError<",
              "  ValidError,",
              "  { readonly brand: unique symbol }",
              '>()("ValidError", { detail: Schema.String }) {}',
              "export const valid: Effect.Effect<void, ValidError> = Effect.void;",
              "export const finite = Schema.Finite;",
              'export const typedTry = Effect.try({ try: () => 1, catch: () => new ValidError({ detail: "failed" }) });',
              'export const configValue = Config.String("SIGNATURE_KIT_DEMO");',
              "export const secureValue = SecureRandom.SecureRandom.use((random) => random.uuidV4());",
              "export const secureInEffect = Effect.gen(function* () { const random = yield* SecureRandom.SecureRandom; return yield* random.uuidV4(); });",
              "",
            ].join("\n"),
          });
          expectAccepted(accepted.files);
        }).pipe(Effect.scoped),
      ),
    30000,
  );

  it(
    "rejects global fetch, timers and Promise construction only in library sources",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const harness = [
            'import { Effect } from "effect";',
            'export const fetched = () => fetch("https://example.test");',
            'export const fetchedInEffect = Effect.gen(function* () { yield* Effect.void; return fetch("https://example.test"); });',
            "export const timer = () => setTimeout(() => undefined, 1);",
            "export const timerInEffect = Effect.gen(function* () { yield* Effect.void; return setTimeout(() => undefined, 1); });",
            "export const pending = new Promise<void>((resume) => resume());",
            "",
          ].join("\n");
          const rejected = yield* fixtureProgram({
            "packages/fixture/src/library.ts": harness,
            "packages/fixture/src/nested/deep/library.ts": harness,
            "packages/fixture/__tests__/harness.ts": harness,
            "packages/fixture/src/nested/__tests__/harness.ts": harness,
          });
          const found = yield* reportedDiagnostics(rejected.directory, rejected.files);
          expect(found.filter((entry) => !entry.includes("promise-in-effect")).sort()).toEqual(
            ["packages/fixture/src/library.ts", "packages/fixture/src/nested/deep/library.ts"]
              .flatMap((file) => [
                `error effecttsgo(global-fetch) ${file}:2`,
                `error effecttsgo(global-fetch-in-effect) ${file}:3`,
                `error effecttsgo(global-timers) ${file}:4`,
                `error effecttsgo(global-timers-in-effect) ${file}:5`,
                `error effecttsgo(new-promise) ${file}:6`,
              ])
              .sort(),
          );
          const accepted = yield* fixtureProgram({
            "packages/fixture/src/library.ts": [
              'import { Duration, Effect } from "effect";',
              'import { HttpClient } from "effect/http";',
              'export const fetched = HttpClient.HttpClient.use((client) => client.get("https://example.test"));',
              "export const delayed = Effect.sleep(Duration.millis(1));",
              "export const pending = Effect.callback<void>((resume) => resume(Effect.void));",
              "",
            ].join("\n"),
            "packages/fixture/src/nested/__tests__/random.ts": [
              'import { Effect } from "effect";',
              "export const randomValue = Math.random();",
              "export const randomId = crypto.randomUUID();",
              "export const randomInEffect = Effect.sync(() => Math.random());",
              "export const randomIdInEffect = Effect.sync(() => crypto.randomUUID());",
              "",
            ].join("\n"),
          });
          expectAccepted(accepted.files);
        }).pipe(Effect.scoped),
      ),
    30000,
  );

  it(
    "reports repeated and unfailable error handling on never-failing Digest method calls",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const rejected = yield* fixtureProgram({
            "digest.ts": [
              'import { Effect, Schema } from "effect";',
              'import { Digest } from "effect/crypto";',
              "export class DigestFailed extends Schema.TaggedError<",
              "  DigestFailed,",
              "  { readonly brand: unique symbol }",
              '>()("DigestFailed", {}) {}',
              'type Service = Digest.Digest["Service"];',
              "export const orDieEveryYield = (digest: Service) => Effect.gen(function* () {",
              "  const bytes = yield* digest.digest(Digest.sha256, new Uint8Array()).pipe(Effect.orDie);",
              "  return yield* digest.digestHex(Digest.sha256, bytes).pipe(Effect.orDie);",
              "});",
              "export const mapErrorEveryYield = (digest: Service) => Effect.gen(function* () {",
              "  const bytes = yield* digest.digest(Digest.sha256, new Uint8Array()).pipe(Effect.mapError(() => new DigestFailed()));",
              "  return yield* digest.digestHex(Digest.sha256, bytes).pipe(Effect.mapError(() => new DigestFailed()));",
              "});",
              "export const caught = (digest: Service) => digest.digest(Digest.sha256, new Uint8Array()).pipe(Effect.catch(() => Effect.fail(new DigestFailed())));",
              "",
            ].join("\n"),
          });
          const found = yield* reportedDiagnostics(rejected.directory, rejected.files);
          expect(found).toEqual(
            expect.arrayContaining([
              "error effecttsgo(redundant-or-die) digest.ts:9",
              "error effecttsgo(redundant-map-error) digest.ts:13",
              "error effecttsgo(catch-unfailable-effect) digest.ts:16",
            ]),
          );
          const accepted = yield* fixtureProgram({
            "digest.ts": [
              'import { Effect } from "effect";',
              'import { Digest } from "effect/crypto";',
              "export const hoisted = Effect.gen(function* () {",
              "  const digest = yield* Digest.Digest;",
              "  const bytes = yield* digest.digest(Digest.sha256, new Uint8Array());",
              "  return yield* digest.digestHex(Digest.sha256, bytes);",
              "});",
              "",
            ].join("\n"),
          });
          expectAccepted(accepted.files);
        }).pipe(Effect.scoped),
      ),
    30000,
  );
});
