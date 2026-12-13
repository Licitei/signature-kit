import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { Duration } from "effect";
import { localWorker } from "../src/worker-server.js";

BrowserRuntime.runMain(
  localWorker({
    signingWorkers: 2,
    signingHelperTimeout: Duration.seconds(2),
    createSigningHelper: () =>
      new Worker(new URL("./failing-signing-helper.worker.ts", import.meta.url), {
        type: "module",
        name: self.name,
      }),
  }),
);
