---
packages:
  "@signature-kit/browser":
    type: patch
  "@signature-kit/engine":
    type: patch
---

## Batches keep their worker, and malformed compose input stays typed

- A batch from `prepareBatch` now keeps its worker from idle eviction until `releaseBatch` succeeds or answers `batchUnknown`. The hold belongs to the worker generation that prepared the batch and ends if that worker crashes.
- `composeDocument` with events enabled now rejects `null`, `undefined`, numbers, booleans and strings with the same `pdfComposeFailed` / `invalidDocument` error as without events, instead of a defect.
- Concurrent reads of a cross-worker revision copy no longer release the fresh copy another reader just made.
- If a caller interrupts `prepareBatch` after the worker has prepared the batch, the client cancels and releases that batch and drops its hold. An interrupted `releaseBatch` whose release reached the worker also drops the hold.
- A response that arrives after its worker generation ended is no longer retained; the call fails with `workerUnavailable`, and replacement workers stay eligible for idle eviction.
- Cross-worker revision copies are recreated at most three times before failing with `workerUnavailable`.
- Concurrent `confirmPdf` calls that receive the same signed revision share one hold. An interrupted caller's late cleanup no longer releases a revision that another caller received.
- A response from a worker generation that has ended now fails with `workerUnavailable`, whether or not `idleTimeoutMs` is set. Previously the call succeeded and later failed with `staleHandle`.
- Closing the client layer now lets an admitted `releaseBatch` finish before in-flight calls are interrupted.
- If a caller interrupts `composeDocument` after the worker has composed the document, the client releases the composed revision.
- `lifecycleLayer` now has type `Layer<Lifecycle>`. The internal lifecycle publisher is a `Context.Reference` whose default does nothing.
- A signed revision delivered by `confirmPdf` now stays open after `releasePdf`, even when another interrupted confirmation of the same preparation is cleaned up later. The client releases the revision only when no caller received it.
- If a caller interrupts `confirmPdf` while the `pdf.signed` event is emitted, the client releases that caller's signed revision. It stays open if another caller received it.
- `releaseBatch` now drops cross-worker copies of the batch's revisions as soon as the worker confirms the release, even if the caller is interrupted afterwards.
- Interrupting a call that is copying a revision to the other worker now returns promptly instead of waiting for the copy. The client releases a copy that arrives late.
- `confirmPdf` no longer waits forever when the worker times out or crashes while an interrupted confirmation is being discarded. The wait ends with the discard or the worker, and counts toward the `sign` deadline.
- An interrupt that lands just as a call returns no longer leaves its result behind. This covers every client method that creates a document revision, an A1 session, a preparation or a batch, and `Documents.open`, `openBlob`, `retain`, `A1Sessions.open` and `PdfSignatures.prepare` on the server.
- The README documents when `confirmPdf` fails with `preparationUnknown` because another caller's interrupted confirmation was discarded.
- **Breaking:** `currentEvents` is removed from `@signature-kit/engine/events` and `@signature-kit/engine/rpc`. Read the events service with `yield* SignatureKitEvents`, which both subpaths export.
- Interrupting `PdfEngine.optimizeToTarget`, `merge`, `decrypt`, `redact` or `sanitize` no longer deadlocks the Node engine. The rollback now runs after the engine lock is released.
- `PdfEngine` and `PdfSignatures` methods, and `Batches.prepare`, release the revisions they created if they are interrupted at any point before the result is returned.
- If every caller of `PdfSignatures.confirm` is interrupted after the document is signed, the engine releases the signed revision and the preparation. `confirm` accepts an optional rollback scope, like `prepare`.
- The README and the Effect runtime page explain who releases a document opened inside `Effect.all`, `Effect.race` or `Effect.timeout`.
- `PdfSignatures.confirm` keeps at most one signature per preparation, for every policy and for A1 and external signers. Once a signature exists, a retry after a failed or interrupted timestamp request reuses it and does not call the signer again. Before, interrupting an A1 AD-RB or external confirmation right after signing and retrying produced a second signature.
- Closing or replacing an A1 session drops the signatures kept for `confirm` retries.
- A release hook that fails with a defect no longer stops the release of the other revisions of a split, a fitted PDF, an ICP-Brasil signature or a batch. The other release hooks still run too.
- Interrupting `signIcpBrasilPdf` just as it completes no longer leaves the signed revision open.
- The README and the Effect runtime page explain when `PdfSignatures.confirm` can be retried and what happens when an external signer is interrupted during its call.
