import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import type { ValidationError } from "@signature-kit/engine/document-validation";
import type { LocalError } from "@signature-kit/engine/rpc";
import type { ParsersError } from "@signature-kit/engine/parsers";
import { Effect, ManagedRuntime } from "effect";
import { it } from "vitest";
import { runRuntimeContract } from "../../../tooling/testing/runtime-contract.js";
import ecpfUrl from "../../../tooling/testing/fixtures/local/ecpf.p12?inline";

const createWorker = () =>
  new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });

it("passes the shared runtime contract through the browser workers", async () => {
  const pfx = new Uint8Array(await (await fetch(ecpfUrl)).arrayBuffer());
  await using runtime = ManagedRuntime.make(localClientLayer(createWorker));
  const client = await runtime.runPromise(Effect.service(LocalClient));
  await runtime.runPromise(
    runRuntimeContract<LocalError | ParsersError | ValidationError>(
      {
        compose: (document) => client.composeDocument(document),
        open: (bytes) => client.openDocument(bytes, { transfer: false }),
        export: (handle) => client.exportDocument(handle),
        release: (handle) => client.releaseDocument(handle),
        signA1: (credentials, document) =>
          client
            .withA1(credentials, (signer) => signer.signPdf(document))
            .pipe(Effect.map(({ pdf }) => pdf)),
        verify: (revision) => client.verifyPdf(revision),
        validateOffline: (revision) => client.validatePdf(revision, { mode: "offline" }),
        extractText: (bytes) => client.extractText(bytes.slice()),
      },
      pfx,
    ),
  );
}, 60_000);
