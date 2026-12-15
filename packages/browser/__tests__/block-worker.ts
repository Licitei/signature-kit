import "../src/worker.js";

const channel = new BroadcastChannel(self.name);
channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
  if (typeof data !== "number") return;
  channel.postMessage("busy");
  const started = performance.now();
  const until = started + data;
  while (performance.now() < until);
  channel.postMessage(performance.now() - started);
});

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (event.data === "crash") throw new Error("Worker crash");
});
