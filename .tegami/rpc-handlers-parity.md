---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Portable RPC handlers in the engine

The worker RPC handlers now live in the engine, so a Node server can serve the same `LocalServerRpcs` contract as the browser worker. `@signature-kit/engine/rpc-signing-handlers` exports `signingHandlersLayer`, the `ServerPlatform` service (offscreen-canvas support and observability install) and `RegisteredFonts` (`registeredFontsLayer`). `@signature-kit/engine/rpc-tools-handlers` exports `toolsHandlersLayer`, the `PageRenderer` service that renders a page bitmap, and `registeredStampResolverLayer`, which resolves stamps with the registered fonts. The two subpaths are separate so the signing worker does not load the tools handlers. The `RegisterFonts` RPC, `fontKey`, `RegisteredFont`, `ToolsServerRpcs` and `LocalServerRpcs` are exported from `@signature-kit/engine/rpc`.

`RegisterFonts` now validates and merges in one atomic step and enforces the same 60-font limit as the replayed `Hello` state, so concurrent registrations can no longer leave the worker with fewer fonts than the client replays after a restart.

Interrupted requests no longer leak or break resources:

- A request that creates a document, A1 session or batch releases it when it is interrupted after the worker committed it. An interrupted batch is cancelled before it is released.
- An interrupted `PdfPrepare` rolls back only its own preview and only a preparation it created, so an equivalent prepare that shares the preparation id keeps working.
- An interrupted `PdfConfirm` releases the receipt only when no confirm of the same preparation delivered it and none is still waiting. A later confirm then fails with `preparationUnknown` instead of returning a released handle.

In `@signature-kit/browser`, interrupting a call that creates worker state no longer cancels the worker request. The client waits for the answer and releases what nobody received: documents, previews, A1 sessions, batches, preparations and receipts that were not delivered. An abandoned preparation or receipt is released once, after every other prepare and confirm that could still deliver it has finished. This cleanup runs under the control deadline: if the worker does not answer in time, the client replaces the worker. Fonts that the worker registered after the caller was interrupted are still added to the replay state. A tools worker that stops answering is still replaced after the interruption.
