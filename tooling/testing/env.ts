import { Config } from "effect";

export const enabledEnv = (name: string): Config.Config<boolean> =>
  Config.String(name).pipe(
    Config.withDefault("0"),
    Config.map((value) => value === "1"),
  );
