---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Local batch signing

`prepareBatch` reviews a set of document revisions against one signing template (existing field, fixed placement or named anchor) and returns a snapshot with a typed reason for every item that needs attention. `confirmBatch` signs the reviewed items, `batchEvents` streams the snapshot and ordered deltas, and `releaseBatch` frees the batch-owned handles. Batches keep a per-batch byte reservation and resume after a page reload without re-signing committed items.
