import { Config, Option, Schema } from "effect";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

export const performanceOptions = Config.all({
  novelPdf: Config.String("SIGNATURE_KIT_BENCH_NOVEL_PDF").pipe(Config.withDefault("")),
  benchmarkLabel: Config.NonEmptyString("SIGNATURE_KIT_BENCH_LABEL").pipe(
    Config.withDefault("current"),
  ),
  perfTrials: Config.schema(PositiveInt, "SIGNATURE_KIT_PERF_TRIALS").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  bookBrowserTrials: Config.schema(PositiveInt, "SIGNATURE_KIT_BOOK_BROWSER_TRIALS").pipe(
    Config.withDefault(9),
  ),
  bookBrowserModes: Config.Array(Schema.NonEmptyString, "SIGNATURE_KIT_BOOK_BROWSER_MODES").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  benchmarkBaselineDirectory: Config.NonEmptyString("SIGNATURE_KIT_BENCH_BASELINE").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
  benchmarkSaveBaselineDirectory: Config.NonEmptyString("SIGNATURE_KIT_BENCH_SAVE_BASELINE").pipe(
    Config.option,
    Config.map(Option.getOrUndefined),
  ),
});
