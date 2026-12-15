self.postMessage("busy");
const started = performance.now();
const until = started + 60_000;
while (performance.now() < until);
self.postMessage(performance.now() - started);
