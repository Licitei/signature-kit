---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Batch admission, cleanup and terminal states

`Batches` from `@signature-kit/engine/batches` now counts the working set of every item still being prepared when it admits the next one. Before, two items prepared at the same time could both be admitted, and the larger one could then wait forever for byte permits. A signing item that waits for byte permits now also stops waiting when the batch is cancelled. Each prepared item owns its retained source, preview and preparation in its own scope. Explicit `release` and runtime shutdown run the same cleanup once. That cleanup releases every resource even when one release fails, and it removes the batch even when cleanup reports a defect. Release defects are no longer hidden in a debug log. Typed release failures are still treated as settled. A defect or interruption in a running batch now always ends the batch in a terminal state, so `events` completes and `release` is accepted. The batch reports `batchExecutionFailed` on the wire. The runner fiber exit keeps the original cause, while its span stays sanitized. Interrupting `prepare` while a stamp or font asset is loading, or while the signature is being prepared, now exits at once and releases what the item retained. If discarding an unselected item fails during `confirm`, the batch fails before any document is signed. A consumer still reading `events` when the batch is released now receives the terminal state. `prepare` decodes its input before reading the template, so a malformed direct call fails with `batchSelection` without touching any document.

`finalizeRelease`, which `makeFitPdf` and `makeWithA1` use, now lets defects through to the scope finalizer. `makeFitPdf` releases every split revision even when one release fails.
