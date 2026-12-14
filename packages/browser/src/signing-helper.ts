import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { signingHelperWorker } from "./signing-helper-server.js";

const worker = typeof self !== "undefined" && typeof document === "undefined" ? self : undefined;
worker?.addEventListener(
  "message",
  ({ data }) => BrowserRuntime.runMain(signingHelperWorker(data)),
  {
    once: true,
  },
);
