import "../src/worker.js";

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (event.data === "crash") throw new Error("Worker crash");
});
