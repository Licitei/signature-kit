import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { PdfCoreErrorCodeValue } from "../../src/wasm/config.js";

const Context = Schema.Union([
  Schema.Struct({ failure: Schema.String }),
  Schema.Struct({ textLimited: Schema.Boolean, textPages: Schema.Finite }),
]);
const Report = Schema.Array(
  Schema.Struct({
    reserveBytes: Schema.Finite,
    pages: Schema.Finite,
    reserved: Schema.String,
    pressured: Context,
    released: Context,
  }),
);

const sweep = Effect.callback<string>((resume) => {
  execFile(
    process.execPath,
    [
      "--wasm-max-mem-pages=128",
      fileURLToPath(new URL("../fixtures/memory-exhaustion.mjs", import.meta.url)),
    ],
    { cwd: fileURLToPath(new URL("../..", import.meta.url)), maxBuffer: 1024 * 1024 },
    (error, stdout, stderr) =>
      resume(
        error === null
          ? Effect.succeed(stdout)
          : Effect.die(new Error(`memory exhaustion fixture failed: ${stderr}`)),
      ),
  );
});

describe("WebAssembly memory exhaustion", () => {
  it.live(
    "reads the same revision again once the memory pressure is released",
    () =>
      Effect.gen(function* () {
        const report = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Report))(
          yield* sweep,
        );
        const exhausted = report.filter(
          ({ pressured }) =>
            "failure" in pressured && pressured.failure === PdfCoreErrorCodeValue.memoryExhausted,
        );
        expect(exhausted.length).toBeGreaterThan(0);
        for (const { pages, pressured, released } of report) {
          expect(pages).toBe(150);
          expect(released).toEqual({ textLimited: false, textPages: 150 });
          expect("textLimited" in pressured && pressured.textLimited).toBe(false);
        }
      }),
    120_000,
  );
});
