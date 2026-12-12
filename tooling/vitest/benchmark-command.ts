import { defineBrowserCommand } from "@vitest/browser-playwright";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Effect, Schema } from "effect";
import type { CDPSession } from "playwright";

declare module "vitest/browser" {
  interface BrowserCommands {
    sampleRuntimeMemory: (options?: { readonly collectGarbage?: boolean }) => Promise<{
      readonly pageHeapBytes: number;
      readonly workerHeapBytes: number;
      readonly workerBackingBytes: number;
      readonly workers: number;
      readonly perWorker: ReadonlyArray<{
        readonly url: string;
        readonly heapBytes: number;
        readonly backingBytes: number;
      }>;
    }>;
    writeBenchmark: (name: string, json: string) => Promise<string>;
  }
}

const HeapUsage = Schema.Struct({
  id: Schema.Finite,
  result: Schema.optional(
    Schema.Struct({
      usedSize: Schema.Finite,
      backingStorageSize: Schema.optional(Schema.Finite),
    }),
  ),
});
const decodeHeapUsage = Schema.decodeUnknownOption(Schema.fromJsonString(HeapUsage));

const collectWorkerGarbage = (session: CDPSession, sessionId: string, id: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      session.off("Target.receivedMessageFromTarget", listen);
      resolve();
    }, 10_000);
    const listen = (event: { sessionId: string; message: string }) => {
      if (event.sessionId !== sessionId) return;
      const decoded = decodeHeapUsage(event.message);
      if (decoded._tag === "None" || decoded.value.id !== id) return;
      clearTimeout(timer);
      session.off("Target.receivedMessageFromTarget", listen);
      resolve();
    };
    session.on("Target.receivedMessageFromTarget", listen);
    void session.send("Target.sendMessageToTarget", {
      sessionId,
      message: JSON.stringify({ id, method: "HeapProfiler.collectGarbage" }),
    });
  });

const workerHeap = (session: CDPSession, sessionId: string, id: number) =>
  new Promise<{ readonly used: number; readonly backing: number }>((resolve) => {
    const timer = setTimeout(() => {
      session.off("Target.receivedMessageFromTarget", listen);
      resolve({ used: 0, backing: 0 });
    }, 2000);
    const listen = (event: { sessionId: string; message: string }) => {
      if (event.sessionId !== sessionId) return;
      const decoded = decodeHeapUsage(event.message);
      if (decoded._tag === "None" || decoded.value.id !== id) return;
      clearTimeout(timer);
      session.off("Target.receivedMessageFromTarget", listen);
      resolve({
        used: decoded.value.result?.usedSize ?? 0,
        backing: decoded.value.result?.backingStorageSize ?? 0,
      });
    };
    session.on("Target.receivedMessageFromTarget", listen);
    void session.send("Target.sendMessageToTarget", {
      sessionId,
      message: JSON.stringify({ id, method: "Runtime.getHeapUsage" }),
    });
  });

export const sampleRuntimeMemory = defineBrowserCommand(
  ({ page }, options?: { readonly collectGarbage?: boolean }) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const collect = options?.collectGarbage === true;
          const pageSession = yield* Effect.acquireRelease(
            Effect.promise(() => page.context().newCDPSession(page)),
            (session) => Effect.promise(() => session.detach()),
          );
          if (collect) yield* Effect.promise(() => pageSession.send("HeapProfiler.collectGarbage"));
          yield* Effect.promise(() => pageSession.send("Performance.enable"));
          const { metrics } = yield* Effect.promise(() =>
            pageSession.send("Performance.getMetrics"),
          );
          const pageHeapBytes = metrics.find(({ name }) => name === "JSHeapUsedSize")?.value ?? 0;
          const browser = page.context().browser();
          if (browser === null) {
            return {
              pageHeapBytes,
              workerHeapBytes: 0,
              workerBackingBytes: 0,
              workers: 0,
              perWorker: [],
            };
          }
          const session = yield* Effect.acquireRelease(
            Effect.promise(() => browser.newBrowserCDPSession()),
            (session) => Effect.promise(() => session.detach()),
          );
          const { targetInfos } = yield* Effect.promise(() => session.send("Target.getTargets"));
          const workers = targetInfos.filter(({ type }) => type === "worker");
          const usages = yield* Effect.promise(() =>
            Promise.all(
              workers.map(async ({ targetId }, index) => {
                const { sessionId } = await session.send("Target.attachToTarget", {
                  targetId,
                  flatten: false,
                });
                if (collect) await collectWorkerGarbage(session, sessionId, -(index + 1));
                const usage = await workerHeap(session, sessionId, index + 1);
                await session.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
                return usage;
              }),
            ),
          );
          return {
            pageHeapBytes,
            workerHeapBytes: usages.reduce((sum, { used }) => sum + used, 0),
            workerBackingBytes: usages.reduce((sum, { backing }) => sum + backing, 0),
            workers: workers.length,
            perWorker: workers.map(({ url }, index) => ({
              url,
              heapBytes: usages[index]?.used ?? 0,
              backingBytes: usages[index]?.backing ?? 0,
            })),
          };
        }),
      ),
    ),
);

export const benchmarkWriter = (label: string) =>
  defineBrowserCommand(async (_context, name: string, json: string) => {
    const directory = path.resolve(".cache/bench-v2");
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `${name}-${label}.json`.replace(/[^a-z0-9.-]/gi, "-"));
    await writeFile(file, json);
    return file;
  });
