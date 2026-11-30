import { Effect } from "effect";
import { expect, it } from "vitest";
import { pdfCoreBrowserLayer } from "@signature-kit/engine/wasm/browser";
import pfxUrl from "../../../tooling/testing/fixtures/cosign/ecpf.p12?url&inline";
import rootUrl from "../../../tooling/testing/fixtures/cosign/root.der?url&inline";
import { measureRevisionHash } from "../bench/revision-hash.js";

it("interleaves full and checkpointed hashing, preparation, and comparison", async () => {
  const pfx = new Uint8Array(await (await fetch(pfxUrl)).arrayBuffer());
  const root = new Uint8Array(await (await fetch(rootUrl)).arrayBuffer());
  const measurements = await Effect.runPromise(
    measureRevisionHash(pfx, root).pipe(Effect.provide(pdfCoreBrowserLayer)),
  );
  expect(measurements["checkpointed.byteRangeDigest"]?.trials).toBe(12);
  console.info(JSON.stringify(measurements));
}, 120_000);
