import { Effect, Layer } from "effect";
import { readFile } from "node:fs/promises";
import { codecsLayer } from "../src/wasm/codecs.js";
import { nodeComposeLayer } from "../src/wasm/node.js";
import { pdfCoreLayer } from "../src/wasm/pdf-core.js";
import { measureRevisionHash } from "./revision-hash.js";

const pfx = await readFile(
  new URL("../../../tooling/testing/fixtures/cosign/ecpf.p12", import.meta.url),
);
const root = await readFile(
  new URL("../../../tooling/testing/fixtures/cosign/root.der", import.meta.url),
);
const wasm = await WebAssembly.compile(
  await readFile(new URL("../dist/wasm/signature-kit.wasm", import.meta.url)),
);
const codecs = await WebAssembly.compile(
  await readFile(new URL("../dist/wasm/codecs.wasm", import.meta.url)),
);
const measurements = await Effect.runPromise(
  measureRevisionHash(pfx, root).pipe(
    Effect.provide(
      Layer.mergeAll(pdfCoreLayer(wasm), codecsLayer(Effect.succeed(codecs)), nodeComposeLayer),
    ),
  ),
);
console.info(JSON.stringify(measurements, null, 2));
