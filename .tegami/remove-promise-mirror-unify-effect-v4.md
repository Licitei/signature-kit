---
packages:
  "@signature-kit/engine":
    type: minor
  "@signature-kit/browser":
    type: minor
---

## Use Effect 4 services with a consumer-owned ManagedRuntime

Use `ManagedRuntime.make(layer)` and `runtime.runPromise(program)` in async entry points. The Promise clients, shared Node helpers and signing worker server subpath have been removed. Use `withA1` for scoped signing, `fitPdf` for byte budgets and the optional `eventsLayer` for product events.

Upgrade the browser client and worker together for RPC protocol 20. Use `composeDocument`, `zipExtract` and `paintPage` for composition, ZIP extraction and painting.
