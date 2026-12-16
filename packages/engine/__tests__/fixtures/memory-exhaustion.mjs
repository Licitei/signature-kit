import { readFile } from "node:fs/promises";
import { Effect, Exit, Scope } from "effect";
import { Documents } from "../../dist/engine.js";
import { PdfEngine } from "../../dist/pdf-engine.js";
import { PdfSignatures } from "../../dist/pdf-signatures.js";
import { SigningPdfCore } from "../../dist/wasm/pdf-signing-core.js";
import { nodePdfSigningLayer } from "../../dist/wasm/node.js";

const pdf = new Uint8Array(
  await readFile(
    new URL("../../../../crates/pdf/tests/fixtures/pdf/habilitacao-150.pdf", import.meta.url),
  ),
);

const report = await Effect.runPromise(
  Effect.forEach(
    Array.from({ length: 40 }, (_, step) => (5120 + step * 64) * 1024),
    (reserveBytes) =>
      Effect.gen(function* () {
        const documents = yield* Documents;
        const engine = yield* PdfEngine;
        const signatures = yield* PdfSignatures;
        const core = yield* SigningPdfCore;
        const source = yield* documents.open(pdf);
        const pages = (yield* engine.inspect(source.handle)).pageCount;
        const context = signatures.placementContext(source).pipe(
          Effect.match({
            onFailure: (error) => ({ failure: error.pdfCode ?? error.code }),
            onSuccess: ({ textLimited, textPages }) => ({
              textLimited,
              textPages: textPages.length,
            }),
          }),
          Effect.catchDefect(() => Effect.succeed({ failure: "trap" })),
        );
        const reserve = yield* Scope.make();
        const reserved = yield* core.pipe(
          Effect.flatMap((backend) =>
            backend.openSigningDocument([Uint8Array.of(0)], reserveBytes),
          ),
          Scope.provide(reserve),
          Effect.match({ onFailure: (error) => error.code, onSuccess: () => "reserved" }),
          Effect.catchDefect(() => Effect.succeed("trap")),
        );
        const pressured = yield* context;
        yield* Scope.close(reserve, Exit.void);
        const released = yield* context;
        return { reserveBytes, pages, reserved, pressured, released };
      }).pipe(Effect.scoped, Effect.provide(nodePdfSigningLayer())),
  ),
);
process.stdout.write(JSON.stringify(report));
