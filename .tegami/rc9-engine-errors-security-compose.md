---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Smaller browser imports, safer Node validation and more flexible PDF layouts

Compose builders can be bundled independently of the encoder. Error formatting no longer imports the vision pipeline. Compose and RPC exports now include `ComposeFontSchema`.

Node validation checks every DNS answer again when opening a connection and refuses empty answers, private addresses and reserved networks. Parser events retain the input size bucket across buffer transfers. Compose keeps its font registry for five idle minutes.

Letterheads support larger logos. Signature blocks accept custom dimensions and extra lines. Proposals can display and calculate unit prices with `unitPriceDigits` while keeping totals at currency precision.
