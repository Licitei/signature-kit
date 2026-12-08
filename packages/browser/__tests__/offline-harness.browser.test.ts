import { Effect } from "effect";
import { commands } from "vitest/browser";
import { expect, it } from "vitest";

const startWorker = (url: URL) =>
  Effect.acquireRelease(
    Effect.sync(() => new Worker(url, { type: "module" })),
    (worker) => Effect.sync(() => worker.terminate()),
  );

const busyWorker = startWorker(new URL("./busy.worker.ts", import.meta.url)).pipe(
  Effect.tap((worker) =>
    Effect.callback<void>((resume) => {
      worker.addEventListener("message", () => resume(Effect.void), { once: true });
    }),
  ),
);

const probeUrl = () => new URL(`/__offline_harness_probe?${performance.now()}`, location.href).href;

const pageReachable = Effect.promise(() =>
  fetch(probeUrl()).then(
    () => true,
    () => false,
  ),
);

const workerReachable = (worker: Worker) =>
  Effect.callback<boolean>((resume) => {
    worker.addEventListener(
      "message",
      ({ data }) => resume(Effect.succeed(data === true)),
      { once: true },
    );
    worker.postMessage(probeUrl());
  });

const workerLoads = Effect.scoped(
  Effect.gen(function* () {
    const worker = yield* startWorker(new URL("./fetch-probe.worker.ts", import.meta.url));
    return yield* Effect.callback<boolean>((resume) => {
      worker.addEventListener("error", () => resume(Effect.succeed(false)), { once: true });
      worker.addEventListener("message", () => resume(Effect.succeed(true)), { once: true });
      worker.postMessage(probeUrl());
    });
  }),
);

const blocked = Effect.acquireRelease(
  Effect.promise(() => commands.blockLocalRuntimeNetwork(true)),
  () => Effect.promise(() => commands.blockLocalRuntimeNetwork(false)),
);

it("blocks page and worker requests without waiting on a worker stuck in synchronous work", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* busyWorker;
        const prober = yield* startWorker(new URL("./fetch-probe.worker.ts", import.meta.url));
        const started = performance.now();
        const offline = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* blocked;
            return {
              page: yield* pageReachable,
              worker: yield* workerReachable(prober),
              newWorker: yield* workerLoads,
            };
          }),
        );
        const online = {
          page: yield* pageReachable,
          worker: yield* workerReachable(prober),
          newWorker: yield* workerLoads,
        };
        return { offline, online, ms: performance.now() - started };
      }),
    ),
  );
  expect(result.offline).toEqual({ page: false, worker: false, newWorker: false });
  expect(result.online).toEqual({ page: true, worker: true, newWorker: true });
  expect(result.ms).toBeLessThan(5_000);
}, 30_000);
