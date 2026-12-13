import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { signingWorker } from "./signing-worker-server.js";

BrowserRuntime.runMain(
  signingWorker({
    signingWorkers: Math.max(0, Math.min(4, navigator.hardwareConcurrency - 1)),
    createSigningHelper: () =>
      new Worker(new URL("./signing-helper.js", import.meta.url), { type: "module" }),
  }),
);
