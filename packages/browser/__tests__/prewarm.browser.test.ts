import { expect, it } from "vitest";
import { ManagedRuntime } from "effect";
import { localClientLayer } from "@signature-kit/browser/client";

const idle = () => new Promise((resolve) => requestIdleCallback(resolve));
const counted = (spawned: Array<string>) => ({
  createToolsWorker: () => {
    spawned.push("tools");
    throw new Error("tools worker unavailable");
  },
  createSignerWorker: () => {
    spawned.push("signer");
    throw new Error("signer worker unavailable");
  },
});

it("prewarms the signer from a native idle callback", async () => {
  const spawned: Array<string> = [];
  await using runtime = ManagedRuntime.make(
    localClientLayer(counted(spawned), { prewarmOnIdle: true }),
  );
  await runtime.runPromise(runtime.contextEffect);
  await expect.poll(() => spawned).toEqual(["signer"]);
});

it("cancels the native idle callback when the client closes before it fires", async () => {
  const spawned: Array<string> = [];
  const runtime = ManagedRuntime.make(localClientLayer(counted(spawned), { prewarmOnIdle: true }));
  await runtime.runPromise(runtime.contextEffect);
  await runtime.dispose();
  await idle();
  await idle();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(spawned).toEqual([]);
});
