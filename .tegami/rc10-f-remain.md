---
packages:
  "@signature-kit/engine":
    type: patch
  "@signature-kit/browser":
    type: patch
---

## Interruptible A1 signing and structured decode failures

`withA1` (engine and `LocalClient`) no longer masks interruption while it opens the A1 session, opens the document, or resolves the stamp and hashes the preparation. Each of these steps registers its rollback in the same atomic step that creates the resource, so an interruption at any point leaves no revision, preparation, or installed A1 session behind. `A1Sessions.open` accepts an optional rollback scope for this, and the worker's `A1Open` handler uses it. `LocalError` gains two optional fields, `schemaName` and `issueMessage`. They are set when the ICP-Brasil options, verification options, batch input, external signer, or document-open options fail to decode. The localized message is unchanged. ICP-Brasil validation data and document validation now read the revision bytes and hash from the leased revision. Releasing the document during the operation no longer fails it.
