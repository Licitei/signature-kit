---
packages:
  "@signature-kit/browser":
    type: patch
---

## Batches keep their worker, and malformed compose input stays typed

- A batch from `prepareBatch` now keeps its worker from idle eviction until `releaseBatch` succeeds or answers `batchUnknown`. The hold belongs to the worker generation that prepared the batch and ends if that worker crashes.
- `composeDocument` with events enabled now rejects `null`, `undefined`, numbers, booleans and strings with the same `pdfComposeFailed` / `invalidDocument` error as without events, instead of a defect.
- Concurrent reads of a cross-worker revision copy no longer release the fresh copy another reader just made.
