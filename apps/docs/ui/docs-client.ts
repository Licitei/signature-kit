import { localClientLayer } from "@signature-kit/browser/client";

export const docsClientLayer = localClientLayer(
  () => new Worker(new URL("./compose-worker.ts", import.meta.url), { type: "module" }),
  { idleTimeoutMs: 30_000 },
);
