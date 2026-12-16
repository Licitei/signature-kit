---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Font registration RPCs live in the RPC contract

`RegisterFonts`, `LocalServerRpcs`, `ToolsServerRpcs`, `RegisteredFont` and `fontKey` are now defined in `@signature-kit/engine/contracts/rpc` next to the RPC groups they extend. `@signature-kit/engine/rpc` exports them as before. The same contract test suite now runs against the browser worker (one worker, and separate tools and signing workers) and the Node `worker_threads` runtime. It covers documents, A1 sessions, prepare and confirm, batches, merge and split, parsers, fonts, and OCSP, CRL and TSA evidence from local servers.
