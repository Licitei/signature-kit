import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { localWorker } from "./worker-server.js";

BrowserRuntime.runMain(
  localWorker({
    signingWorkers: Math.max(0, Math.min(4, navigator.hardwareConcurrency - 1)),
    createSigningHelper: () =>
      new Worker(new URL("./signing-helper.js", import.meta.url), { type: "module" }),
  }),
);
