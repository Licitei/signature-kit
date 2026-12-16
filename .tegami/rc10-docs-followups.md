---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
---

## README updates for the rc.10 runtime changes

The `@signature-kit/engine` README now documents the offline `pdfSignaturesLayer` and the timestamp-capable `pdfTimestampSignaturesLayer()` with `PdfTimestamps`, the `nodePdfSigningLayer({ fonts, network })` network policy, decoded `nodeValidationLayer` options and per-call isolation, `NetworkPolicy.resolveHost` as an `Option`, the `httpResourceLoaderLayer` deadline, URL-keyed evidence caches and the `fetchedEvidenceUnusable` warning. It adds the `rpc-signing-handlers`, `rpc-tools-handlers`, `vision-cpu` and `node-vision` subpaths with a Node RPC server and a Node vision example, the runtime contract coverage, the typed `phase`/`status` of WebAssembly and font load failures, `schemaName`/`issueMessage` on rejected input, and the nine error families.

The `@signature-kit/browser` README documents the on-demand OTLP exporter chunk (ES module workers, `assets/observability-otlp-*.js`, one-second install deadline, Debug-only exporter codes), batch terminal states and release, and a Vision section for the `WebGpu` service and the browser detector layers.
