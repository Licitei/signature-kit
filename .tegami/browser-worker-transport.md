---
packages:
  "@signature-kit/browser":
    type: patch
---

## Lazy workers on the native Effect RPC worker protocol

`localClientLayer` no longer starts a worker while the layer is built. The tools worker starts on the first document or tool call, and the signer worker only for A1, signing or `prewarm()`. Worker creation failures now surface on that first call as `workerUnavailable`. Crash fan-out and respawn come from Effect's RPC worker protocol instead of a second client-side supervisor. Registered fonts reach every new or respawned tools worker as the protocol's initial message. `client.instanceId`, `client.capabilities`, `client.offscreenCanvas` and `client.onlineValidation` are now effects. Client options are validated when the layer is built.
