import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

const DiagnosticsSchema = Schema.Struct({
  diagnostics: Schema.Array(Schema.Struct({ code: Schema.String })),
});

describe("Effect Oxlint integration", () => {
  it(
    "rejects floating Effects and redundant programs through the installed patched linter",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const root = process.cwd();
          yield* Effect.promise(() => mkdir(join(root, ".cache"), { recursive: true }));
          const directory = yield* Effect.acquireRelease(
            Effect.promise(() => mkdtemp(join(root, ".cache", "effect-oxlint-"))),
            (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
          );
          yield* Effect.promise(() =>
            writeFile(
              join(directory, "tsconfig.json"),
              JSON.stringify({
                compilerOptions: {
                  strict: true,
                  target: "ES2022",
                  lib: ["ES2022", "DOM"],
                  module: "ESNext",
                  moduleResolution: "Bundler",
                  types: ["bun"],
                  skipLibCheck: true,
                },
                include: ["*.ts"],
              }),
            ),
          );
          const fixture = join(directory, "fixture.ts");
          yield* Effect.promise(() =>
            writeFile(
              fixture,
              [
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
                "",
              ].join("\n"),
            ),
          );
          const rejected = spawnSync(
            process.execPath,
            [
              resolve(root, "node_modules/oxlint/bin/oxlint"),
              "--config",
              resolve(root, "tooling/oxc/base.json"),
              "--no-ignore",
              "--format",
              "json",
              fixture,
            ],
            { cwd: root, encoding: "utf8" },
          );
          expect(rejected.error).toBeUndefined();
          expect(rejected.status).toBe(1);
          const diagnostics = yield* Schema.decodeUnknownEffect(DiagnosticsSchema)(
            JSON.parse(rejected.stdout),
          );
          expect(diagnostics.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(
            expect.arrayContaining([
              "effecttsgo(floating-effect)",
              "effecttsgo(effect-map-void)",
              "effecttsgo(schema-number)",
              "typescript(consistent-type-assertions)",
              "typescript(no-explicit-any)",
              "effecttsgo(any-unknown-in-error-context)",
              "effecttsgo(effect-try-without-catch)",
              "effecttsgo(prefer-schema-tagged-error)",
              "effecttsgo(process-env)",
              "effecttsgo(process-env-in-effect)",
              "effecttsgo(abort-controller-in-effect)",
              "effecttsgo(global-random)",
              "effecttsgo(crypto-random-uuid)",
            ]),
          );
          yield* Effect.promise(() =>
            writeFile(
              fixture,
              [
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
                "",
              ].join("\n"),
            ),
          );
          const accepted = spawnSync(
            process.execPath,
            [
              resolve(root, "node_modules/oxlint/bin/oxlint"),
              "--config",
              resolve(root, "tooling/oxc/base.json"),
              "--no-ignore",
              "--deny-warnings",
              fixture,
            ],
            { cwd: root, encoding: "utf8" },
          );
          expect(accepted.error).toBeUndefined();
          expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
        }).pipe(Effect.scoped),
      ),
    30000,
  );
});
