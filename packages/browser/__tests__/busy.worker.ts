self.postMessage("busy");
const until = performance.now() + 60_000;
let spins = 0;
while (performance.now() < until) spins += 1;
self.postMessage(spins);
