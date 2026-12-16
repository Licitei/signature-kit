---
packages:
  "@signature-kit/browser":
    replay:
      - exit-prerelease(npm:@signature-kit/browser)
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Online validation and a runtime trust store in your own browser worker

`@signature-kit/browser/worker-server` is public again and exports `localWorker` and `LocalWorkerOptionsSchema`. Build your own worker module with `localWorker({ validation: { trustStore, network } })` to get the same validation options as `nodeValidationLayer` in Node: `trustStore` replaces the ICP-Brasil store, and `network` (the `NetworkPolicy` options) turns on online OCSP and CRL fetches, so `onlineValidation` is `true` in `Hello`. The options are checked against the schema before the worker boots (decode JSON with `LocalWorkerOptionsSchema` and `{ onExcessProperty: "error" }` so unknown keys are not dropped first); an unknown option such as the removed `validationNetwork`, or `network: false`, fails the worker with a defect. The published `@signature-kit/browser/worker` and the signing worker stay offline and unchanged in size.

Evidence requests from the worker now send no cookies and no `Referer`: each request gets its own `RequestInit` with only `credentials: "omit"`, `referrerPolicy: "no-referrer"`, `cache: "no-store"` and `redirect: "manual"`, and never inherits a `FetchHttpClient.RequestInit` (or its headers) from the worker's context. Before, the internal online worker sent the default `Referer`.

`@signature-kit/engine/document-validation` now owns the one validation options schema, `ValidationRuntimeOptionsSchema` (`{ trustStore?, network? }`), used by both `localWorker`'s `validation` and `nodeValidationLayer`; `NodeValidationOptionsSchema` and `NodeValidationOptions` stay as aliases of it. The module also exports the `TrustStoreSource` schema and `decodedTrustStoreLayer`, so browser apps can decode trust stores without the Node subpath.
