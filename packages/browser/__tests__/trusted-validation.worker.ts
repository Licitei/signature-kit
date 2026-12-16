import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { localWorkerFromJson } from "./worker-options.js";

BrowserRuntime.runMain(
  localWorkerFromJson(self.name).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, {
      credentials: "include",
      referrerPolicy: "unsafe-url",
      headers: { "x-app-id": "app-identity", authorization: "Bearer app-token" },
    }),
  ),
);
