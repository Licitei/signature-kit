import { Command, Component, Mount } from "@effect/ui";
import { Effect, Schema } from "effect";

export const Theme = Schema.Literals(["light", "dark"]);
export type Theme = typeof Theme.Type;

export const themeStorageKey = "signaturekit-theme";

export const themeBootScript = `(()=>{const d=document.documentElement;const set=(t)=>{d.dataset.theme=t;d.classList.remove("light","dark");d.classList.add(t);d.style.colorScheme=t};set(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light");const t=localStorage.getItem("${themeStorageKey}");if(t==="light"||t==="dark")set(t)})()`;

export const LoadTheme = Mount.make("LoadTheme", { args: {} }, (node: HTMLElement) =>
  Effect.sync((): Theme =>
    node.ownerDocument.documentElement.dataset.theme === "dark" ? "dark" : "light",
  ),
);

export const ApplyTheme = Command.make("ApplyTheme", { args: { theme: Theme } }, ({ theme }) =>
  Effect.sync(() => {
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.classList.remove("light", "dark");
    root.classList.add(theme);
    root.style.colorScheme = theme;
  }).pipe(
    Effect.andThen(
      Effect.try({
        try: () => localStorage.setItem(themeStorageKey, theme),
        catch: () => undefined,
      }).pipe(Effect.ignore),
    ),
    Effect.as(Component.noop),
  ),
);
