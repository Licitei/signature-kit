---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## Vector signature badge

`appearance: { kind: "badge" }` composes a vector ICP-Brasil badge into the signature widget before the ByteRange is hashed. The badge picks a full or compact variant by widget size, masks the CPF, accepts a PNG or JPEG logo up to 256 KiB, and adds a verification link when the widget and document permissions allow it.
