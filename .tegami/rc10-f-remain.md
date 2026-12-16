---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Interruptible A1 signing and structured decode failures

`withA1` (engine and `LocalClient`) no longer masks interruption while it opens the A1 session, opens the document, or resolves the stamp and hashes the preparation. Each of these steps registers its rollback in the same atomic step that creates the resource, so an interruption at any point leaves no revision, preparation, or installed A1 session behind. `A1Sessions.open`, `PdfSignatures.prepare` and `Documents.open` accept an optional rollback scope for this. Without one, each owns its rollback until it returns its value from an uninterruptible region, so a standalone call that is interrupted, even at its trace span's end, closes the session, releases the document, or releases the preparation and preview. `Documents.openBlob` and `Documents.retain` follow the same rule. `LocalClient.openDocument`, `openA1` and `preparePdf` roll back the same way. If an interrupted call already recorded its result, the client undoes that bookkeeping too, so an idle worker can still shut down. Equivalent preparations share one preparation id. Each acquisition holds its own claim on the shared preparation. Cancelling any of them, including the one that stored it, no longer releases a preparation that was already returned to another caller. `LocalError` gains two optional fields, `schemaName` and `issueMessage`. They are set when the ICP-Brasil options, verification options, batch input, external signer, or document-open options fail to decode. `issueMessage` names declared fields only. Record keys and unexpected keys supplied by the caller appear as `<key>`, judged by the union member that reported the issue. The message never includes the rejected input, even when the decode ran with `reportInput`. The localized message is unchanged. ICP-Brasil validation data and document validation now read the revision bytes and hash from the leased revision. Releasing the document during the operation no longer fails it.
