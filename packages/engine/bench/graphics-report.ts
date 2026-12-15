import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { Effect, Layer } from "effect";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { compose } from "../dist/compose.js";
import { composeFileLayer } from "../dist/wasm/compose.js";
import { renderDocument } from "../dist/pdf-ui.js";
import { GraphicsReport } from "../__tests__/compose/graphics-report.js";

const trials = 15;
const round = (value: number) => Math.round(value * 100) / 100;
const output = process.argv[2] ?? join(homedir(), ".cache/ci-tmp/signaturekit-graphics");

const summary = await Effect.runPromise(
  Effect.gen(function* () {
    const document = yield* renderDocument(GraphicsReport, {});
    const reference = yield* compose(document, { metadata: { title: "Relatório de Licitações" } });
    const digest = createHash("sha256").update(reference).digest("hex");
    const timings: number[] = [];
    for (const _trial of Array.from({ length: trials }, (_, index) => index)) {
      const started = performance.now();
      const pdf = yield* compose(document, { metadata: { title: "Relatório de Licitações" } });
      timings.push(performance.now() - started);
      if (createHash("sha256").update(pdf).digest("hex") !== digest)
        return yield* Effect.die("the report is not deterministic");
    }
    yield* Effect.promise(() => mkdir(output, { recursive: true }));
    yield* Effect.promise(() => writeFile(join(output, "report.pdf"), reference));
    const sorted = [...timings].sort((left, right) => left - right);
    return {
      trials,
      bytes: reference.length,
      minMs: round(sorted[0] ?? 0),
      medianMs: round(sorted[Math.floor((sorted.length - 1) / 2)] ?? 0),
      file: join(output, "report.pdf"),
    };
  }).pipe(
    Effect.provide(
      composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto])),
    ),
  ),
);

console.log(JSON.stringify(summary, undefined, 2));
