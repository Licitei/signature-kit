import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";
import { performanceOptions } from "../performance-options.ts";

const parse = (env: Record<string, string | undefined>) =>
  performanceOptions.parse(ConfigProvider.fromEnvRecord(env));

describe("performanceOptions", () => {
  it.effect("uses defaults only when every variable is absent", () =>
    Effect.gen(function* () {
      expect(yield* parse({})).toEqual({
        novelPdf: "",
        benchmarkLabel: "current",
        perfTrials: undefined,
        bookBrowserTrials: 9,
        bookBrowserModes: undefined,
        benchmarkBaselineDirectory: undefined,
        benchmarkSaveBaselineDirectory: undefined,
      });
    }),
  );

  it.effect("decodes every provided variable", () =>
    Effect.gen(function* () {
      expect(
        yield* parse({
          SIGNATURE_KIT_BENCH_NOVEL_PDF: "/books/novel.pdf",
          SIGNATURE_KIT_BENCH_LABEL: "candidate",
          SIGNATURE_KIT_PERF_TRIALS: "5",
          SIGNATURE_KIT_BOOK_BROWSER_TRIALS: "2",
          SIGNATURE_KIT_BOOK_BROWSER_MODES: "copy,shared",
          SIGNATURE_KIT_BENCH_BASELINE: "/baseline/in",
          SIGNATURE_KIT_BENCH_SAVE_BASELINE: "/baseline/out",
        }),
      ).toEqual({
        novelPdf: "/books/novel.pdf",
        benchmarkLabel: "candidate",
        perfTrials: 5,
        bookBrowserTrials: 2,
        bookBrowserModes: ["copy", "shared"],
        benchmarkBaselineDirectory: "/baseline/in",
        benchmarkSaveBaselineDirectory: "/baseline/out",
      });
    }),
  );

  for (const name of ["SIGNATURE_KIT_PERF_TRIALS", "SIGNATURE_KIT_BOOK_BROWSER_TRIALS"]) {
    for (const value of ["0", "-1", "1.5", "NaN", "Infinity", "three", " "]) {
      it.effect(`rejects ${name}=${JSON.stringify(value)} instead of running zero trials`, () =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(parse({ [name]: value }));
          expect(error._tag).toBe("ConfigError");
          expect(String(error)).toContain(name);
        }),
      );
    }
  }

  it.effect("treats an empty trial count as absent", () =>
    Effect.gen(function* () {
      const options = yield* parse({
        SIGNATURE_KIT_PERF_TRIALS: "",
        SIGNATURE_KIT_BOOK_BROWSER_TRIALS: "",
      });
      expect(options.perfTrials).toBeUndefined();
      expect(options.bookBrowserTrials).toBe(9);
    }),
  );
});
