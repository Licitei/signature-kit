import { defineBrowserCommand } from "@vitest/browser-playwright";
import assert from "node:assert/strict";
import { Effect } from "effect";
import { verifyIndependently } from "../testing/verify-pdf.ts";

declare module "vitest/browser" {
  interface BrowserCommands {
    sampleBatchPageHeap: () => Promise<number>;
  }
}

export const sampleBatchPageHeap = defineBrowserCommand(({ page }) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* Effect.acquireRelease(
          Effect.promise(() => page.context().newCDPSession(page)),
          (session) => Effect.promise(() => session.detach()),
        );
        yield* Effect.promise(() => session.send("Performance.enable"));
        const { metrics } = yield* Effect.promise(() => session.send("Performance.getMetrics"));
        const heap = metrics.find(({ name }) => name === "JSHeapUsedSize");
        assert.ok(heap !== undefined, "Chromium did not report page JS heap usage.");
        return heap.value;
      }),
    ),
  ),
);

declare module "vitest/browser" {
  interface BrowserCommands {
    verifyPdfIndependently: (base64: string, count: number) => Promise<void>;
  }
}

export const verifyPdfIndependently = defineBrowserCommand(
  (_context, base64: string, count: number) =>
    Effect.runPromise(verifyIndependently(new Uint8Array(Buffer.from(base64, "base64")), count)),
);
