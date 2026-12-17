import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { Handle } from "@signature-kit/engine/rpc";
import { Effect, Exit, Fiber, Schedule, Scope } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { expect, it } from "vitest";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import { interruptAtYield } from "../../../tooling/testing/interrupt-at-yield.js";
import { openAll, openFirst, openInTime } from "./fixtures/delivery-boundary.js";
import { findIn, isHandle } from "./messages.js";

const observedWorker = () => {
  const opened = new Set<Handle>();
  const held: Array<() => void> = [];
  const state = { holding: false };
  const layer = localClientLayer(() => {
    const worker = new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" });
    const delivering = new Set<unknown>();
    worker.addEventListener("message", (event: MessageEvent<unknown>) => {
      const handle = findIn(event.data, isHandle);
      if (handle === undefined || delivering.has(event.data)) return;
      opened.add(Handle.make(handle));
      if (!state.holding) return;
      event.stopImmediatePropagation();
      held.push(() => {
        delivering.add(event.data);
        worker.dispatchEvent(new MessageEvent("message", { data: event.data }));
      });
    });
    return worker;
  });
  const arrived = (count: number) =>
    Effect.promise(() => expect.poll(() => held.length, { timeout: 10_000 }).toBe(count));
  const deliver = Effect.sync(() => {
    state.holding = false;
    for (const send of held.splice(0)) send();
  });
  const open = Effect.gen(function* () {
    const client = yield* LocalClient;
    return yield* Effect.filter(Array.from(opened), (handle) =>
      Effect.map(Effect.exit(client.exportDocument(handle)), Exit.isSuccess),
    );
  });
  return { opened, state, arrived, deliver, open, layer };
};

const page = () => createPages(1);
const detached = () => {
  const bytes = page();
  structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
  return bytes;
};

it("releases the documents Effect.all drops when a later branch fails", async () => {
  const worker = observedWorker();
  await Effect.gen(function* () {
    expect(
      Exit.isFailure(yield* Effect.exit(Effect.scoped(openAll(page(), page(), detached())))),
    ).toBe(true);
    expect(worker.opened.size).toBeGreaterThan(0);
    expect(yield* worker.open).toEqual([]);
  }).pipe(Effect.provide(worker.layer), Effect.runPromise);
});

it("releases the document Effect.race drops when both branches open one", async () => {
  const worker = observedWorker();
  await Effect.gen(function* () {
    worker.state.holding = true;
    const scope = yield* Scope.make();
    const racing = yield* Effect.forkChild(openFirst(page(), page()).pipe(Scope.provide(scope)));
    yield* worker.arrived(2);
    yield* worker.deliver;
    const winner = yield* Fiber.join(racing);
    expect(yield* worker.open).toContain(winner.handle);
    yield* Scope.close(scope, Exit.void);
    expect(worker.opened.size).toBe(2);
    expect(yield* worker.open).toEqual([]);
  }).pipe(Effect.provide(worker.layer), Effect.runPromise);
});

it("releases the document Effect.timeout drops when the open answers late", async () => {
  const worker = observedWorker();
  await Effect.gen(function* () {
    worker.state.holding = true;
    yield* Effect.gen(function* () {
      const opening = yield* Effect.forkChild(Effect.exit(Effect.scoped(openInTime(page()))));
      yield* worker.arrived(1);
      yield* TestClock.adjust("11 seconds");
      expect(yield* Fiber.join(opening)).toMatchObject({
        _tag: "Failure",
        cause: { reasons: [{ _tag: "Fail", error: { _tag: "TimeoutError" } }] },
      });
    }).pipe(Effect.provide(TestClock.layer()));
    yield* worker.deliver;
    yield* worker.open.pipe(
      Effect.filterOrFail((open) => open.length === 0),
      Effect.retry(Schedule.spaced("20 millis")),
      Effect.timeout("5 seconds"),
    );
    expect(worker.opened.size).toBe(1);
  }).pipe(Effect.provide(worker.layer), Effect.runPromise);
});

it.each([
  ["Effect.all", () => Effect.asVoid(openAll(page(), page(), page()))],
  ["Effect.race", () => Effect.asVoid(openFirst(page(), page()))],
  ["Effect.timeout", () => Effect.asVoid(openInTime(page()))],
] as const)(
  "leaves no document behind wherever %s is interrupted",
  async (_, combine) => {
    const worker = observedWorker();
    await Effect.gen(function* () {
      const attempt = (point: number) =>
        Effect.gen(function* () {
          const { yields } = yield* interruptAtYield(
            Effect.suspend(() => Effect.ignore(Effect.scoped(combine()))),
            point,
          );
          expect({ point, open: yield* worker.open }).toEqual({ point, open: [] });
          return yields;
        });
      yield* attempt(0);
      const yields = yield* attempt(0);
      yield* Effect.forEach(
        Array.from({ length: yields }, (_, index) => index + 1),
        attempt,
      );
      expect(worker.opened.size).toBeGreaterThan(yields / 2);
    }).pipe(Effect.provide(worker.layer), Effect.runPromise);
  },
  120_000,
);
