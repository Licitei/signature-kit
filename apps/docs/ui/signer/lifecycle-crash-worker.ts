import "../signing-worker";

self.addEventListener("message", (event: MessageEvent<unknown>) => {
  if (event.data === "crash") throw new Error("Worker crash");
});
