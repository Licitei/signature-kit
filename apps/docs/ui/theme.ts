import { Command, Component, Mount } from "@effect/ui";
import { Effect, Schema } from "effect";

export const Theme = Schema.Literals(["light", "dark"]);
export type Theme = typeof Theme.Type;

export const LoadTheme = Mount.make("LoadTheme", { args: {} }, (node: HTMLElement) =>
  Effect.sync(() => {
    const theme: Theme = localStorage.getItem("signaturekit-theme") === "dark" ? "dark" : "light";
    node.setAttribute("data-theme", theme);
    return theme;
  }).pipe(
    Effect.orElseSucceed((): Theme => "light"),
  ),
);

export const SaveTheme = Command.make(
  "SaveTheme",
  { args: { theme: Theme } },
  ({ theme }) =>
    Effect.try({
      try: () => localStorage.setItem("signaturekit-theme", theme),
      catch: () => undefined,
    }).pipe(Effect.ignore, Effect.as(Component.noop)),
);
