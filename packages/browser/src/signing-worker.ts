import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { signingWorker } from "./signing-worker-server.js";

BrowserRuntime.runMain(signingWorker());
