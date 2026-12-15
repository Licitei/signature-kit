import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

import { PdfCoreErrorCodeValue } from "../../dist/wasm/config.js";
import { nodePdfCoreLayer } from "../../dist/wasm/node.js";
import { PdfCore, makePdfCore } from "../../dist/wasm/pdf-core.js";
import { Effect, ManagedRuntime } from "effect";

describe("PdfCore runtime", () => {
  it("runs PdfCore operations from Node with a managed layer", async () => {
    await using runtime = ManagedRuntime.make(nodePdfCoreLayer);
    const core = await runtime.runPromise(Effect.service(PdfCore));
    const pdf = await Effect.runPromise(
      core.create({
        pages: [
          { width: 100, height: 100 },
          { width: 200, height: 100 },
          { width: 300, height: 100 },
        ],
      }),
    );

    const { pages } = await Effect.runPromise(core.document(pdf));
    const optimized = await Effect.runPromise(core.optimize(pdf));
    const optimizedDocument = await Effect.runPromise(core.document(optimized.bytes));
    const chunk = await Effect.runPromise(core.merge([{ pdf, pageIndexes: [1, 2] }]));
    const extracted = await Effect.runPromise(core.document(chunk));

    expect(pages).toHaveLength(3);
    expect(optimized.stats.inputBytes).toBe(pdf.byteLength);
    expect(optimizedDocument.pages).toHaveLength(3);
    expect(extracted.pages.map((page) => page.mediaBox)).toStrictEqual([
      [0, 0, 200, 100],
      [0, 0, 300, 100],
    ]);
  });

  it("rejects with the PdfCoreError", async () => {
    await using runtime = ManagedRuntime.make(nodePdfCoreLayer);
    const core = await runtime.runPromise(Effect.service(PdfCore));
    await expect(
      Effect.runPromise(core.document(new TextEncoder().encode("not a pdf"))),
    ).rejects.toMatchObject({
      _tag: "PdfCoreError",
      code: PdfCoreErrorCodeValue.invalidPdf,
    });
  });

  it("builds a client from a compiled module", async () => {
    const wasm = await readFile(new URL("../../dist/wasm/signature-kit.wasm", import.meta.url));
    const core = await Effect.runPromise(makePdfCore(await WebAssembly.compile(wasm)));

    expect(await Effect.runPromise(core.deflate(new Uint8Array(0)))).toBeInstanceOf(Uint8Array);
  });
});
