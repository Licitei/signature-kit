import { Router } from "@effect/ui";
import { BrowserRouter, HtmlHydrate } from "@effect/ui/html";
import { Effect } from "effect";
import { App } from "./App";
import { AppRoute } from "./routes";

const hydrate = Effect.gen(function* () {
  const stateElement = document.getElementById("eui-state");
  const state = stateElement === null ? {} : JSON.parse(stateElement.textContent ?? "{}");
  const container = document.querySelector<HTMLElement>("[data-eui-app]");
  if (container === null) return yield* Effect.die("Missing app container");
  const root = yield* HtmlHydrate.hydrateEffect(App, Router.props(AppRoute), container, state);
  yield* root.adopted;
  return yield* Effect.never;
}).pipe(
  Effect.scoped,
  Effect.provide(BrowserRouter.layer({ routes: AppRoute })),
);

Effect.runFork(hydrate);
