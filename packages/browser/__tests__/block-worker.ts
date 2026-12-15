import "../src/worker.js";

const channel = new BroadcastChannel(self.name);
channel.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
  if (typeof data !== "number") return;
  channel.postMessage("busy");
  const until = performance.now() + data;
  let spins = 0;
  while (performance.now() < until) spins += 1;
  channel.postMessage(spins);
});
