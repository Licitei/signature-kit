---
packages:
  "@signature-kit/browser":
    type: patch
  "@signature-kit/engine":
    type: patch
---

## Online validation and a runtime trust store in your own browser worker

`@signature-kit/browser/worker-server` is public again and exports `localWorker`, `LocalWorkerOptionsSchema` and `WorkerValidationOptionsSchema`. Build your own worker module with `localWorker({ validation: { trustStore, network } })` to get the same validation options as `nodeValidationLayer` in Node: `trustStore` replaces the ICP-Brasil store, and `network` (the `NetworkPolicy` options) turns on online OCSP and CRL fetches, so `onlineValidation` is `true` in `Hello`. The options are checked against the schema before the worker boots; an unknown option such as the removed `validationNetwork`, or `network: false`, fails the worker with a defect. The published `@signature-kit/browser/worker` and the signing worker stay offline and unchanged in size.

Evidence requests from the worker now send no cookies and no `Referer`: they use `credentials: "omit"`, `referrerPolicy: "no-referrer"` and `cache: "no-store"`, together with the existing manual redirects. Before, the internal online worker sent the default `Referer`.

`@signature-kit/engine/document-validation` exports the `TrustStoreSource` schema and `decodedTrustStoreLayer`, and `@signature-kit/engine/evidence-fetcher` exports `NetworkPolicyOptionsSchema`, so browser apps can decode trust stores and network options without the Node subpath.
