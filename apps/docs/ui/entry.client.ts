import { Router } from "@effect/ui";
import { BrowserRouter, HtmlHydrate } from "@effect/ui/html";
import { Effect, Layer } from "effect";
import { App } from "./App";
import { initDocsAnalytics } from "./analytics";
import { installFeedbackSelection } from "./feedback";
import { AppRoute } from "./routes";
import "./styles/fonts";
import "./styles/fluid.css";
import "./styles/transitions.css";

if (typeof window.requestIdleCallback === "function")
  window.requestIdleCallback(() => initDocsAnalytics(), { timeout: 4000 });
else window.setTimeout(() => initDocsAnalytics(), 2000);

installFeedbackSelection(document);

const stateElement = document.getElementById("eui-state");
const state = stateElement === null ? {} : JSON.parse(stateElement.textContent ?? "{}");
const container = document.querySelector<HTMLElement>("[data-eui-app]");

if (container !== null) {
  const Main = HtmlHydrate.hydrate(App, Router.props(AppRoute), container, state).pipe(
    // [allow-provide: client entry assembles the browser router]
    Layer.provide(BrowserRouter.layer({ routes: AppRoute })),
  );
  Layer.launch(Main).pipe(Effect.runFork);
}
