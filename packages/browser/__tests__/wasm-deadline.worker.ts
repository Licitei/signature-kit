import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { localWorker } from "../src/worker-server.js";

BrowserRuntime.runMain(localWorker({ wasmLoad: { timeoutMillis: 750 } }));
