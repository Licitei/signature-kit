---
packages:
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Lazy workers on the native Effect RPC worker protocol

`localClientLayer` no longer starts a worker while the layer is built. The tools worker starts on the first document or tool call, and the signer worker only for A1, signing or `prewarm()`. Worker creation failures now surface on that first call as `workerUnavailable`. Each worker runs in its own Effect RPC worker protocol session, with no second client-side supervisor. A session is cached only after its worker answers `Hello`, so a worker that never completes the handshake is replaced on the next call. Calls admitted to a session never reach that session's replacement: when a worker crashes, its in-flight and queued calls fail with `workerUnavailable`, and its handles become stale. An idle tools worker is reclaimed only when no call is running and no document is open, without heartbeat requests. Registered fonts reach every new tools worker as the protocol's initial message. `client.instanceId`, `client.capabilities`, `client.offscreenCanvas` and `client.onlineValidation` are now effects. Client options are validated when the layer is built.
