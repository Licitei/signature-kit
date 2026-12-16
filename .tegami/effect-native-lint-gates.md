---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## `isArrayBufferBytes` on the RPC subpath

- `@signature-kit/engine/rpc` exports `isArrayBufferBytes`, the guard for a `Uint8Array` backed by a plain `ArrayBuffer`. The browser canvas uses it in place of its own copy.
