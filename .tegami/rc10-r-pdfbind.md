---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## PDF core bindings split into cohesive modules

The PDF core WebAssembly bindings are now assembled from explicit factories: the WASM memory runtime, the result envelope and its errors, the signing wire decoders, the signing operations, the resident signing document, the shared page readers and lazy range documents. The tools wire decoders moved next to their encoders. The ZIP request runner now lives only in the tools core, so the signing worker no longer carries it. Public exports, layer identities and behavior are unchanged.
