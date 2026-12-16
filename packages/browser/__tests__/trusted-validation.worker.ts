import * as BrowserRuntime from "@effect/platform-browser/BrowserRuntime";
import { TrustStoreSource } from "@signature-kit/engine/document-validation";
import { Effect, Schema } from "effect";
import { localWorker } from "../src/worker-server.js";

BrowserRuntime.runMain(
  Schema.decodeUnknownEffect(Schema.fromJsonString(TrustStoreSource))(self.name).pipe(
    Effect.orDie,
    Effect.flatMap((trustStore) => localWorker({ validation: { trustStore, network: {} } })),
  ),
);
