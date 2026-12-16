---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Node network layers: isolated configurations, one deadline, NodeHttpClient

- Two `nodeValidationLayer` configurations in one layer graph no longer share a validator, trust store, evidence fetcher, HTTP client or `NetworkPolicy`. Before, the first configuration built won, so `{ allowPrivateHosts: false }` could run with another layer's `allowPrivateHosts: true`. Each configuration now builds its own network stack, and all of them still share one `Documents` store.
- Evidence fetches start their timeout before DNS resolution. The `timeoutMillis` budget now covers resolution, every retry and the response body. A fetch that times out while the host is still resolving never sends a request.
- `httpResourceLoaderLayer({ maxBytes, timeoutMillis })` takes an optional `timeoutMillis` (default 30000). A stalled asset origin now fails with `assetLoadFailed` instead of hanging compose.
- **Breaking:** `NetworkPolicy.resolveHost` is now an `Option`. `networkPolicyLayer` sets it to `Option.none()` and `nodeNetworkPolicyLayer` to `Option.some(resolver)`. A custom policy passes `Option.some(resolveHost)` to resolve and check every address.
- `NetworkPolicyError` has a `message` for each code, with en-US and pt-BR text in the new `networkPolicyErrorMessages`.
- `nodePinnedHttpClientLayer` is built on `NodeHttpClient` from `@effect/platform-node`. Every connection resolves through the policy-checked lookup and is not reused. Literal private addresses are still rejected before a request is sent.
- `nodePdfSigningLayer({ fonts, network })` gives the PDF signer its own evidence fetcher, so AD-RT and other RFC 3161 timestamps work in the Node signing layer. `network` takes the `NetworkPolicy` options. By default private and loopback TSA hosts are blocked.
- **Breaking:** `nodeValidationLayer` takes decoded options (`typeof NodeValidationOptionsSchema.Type`): trust anchor `certificate` is a `Uint8Array` and `notAfter` a `Date`. Decode JSON or other untrusted input with `NodeValidationOptionsSchema` first, so a bad base64 certificate or date fails there. The layer checks the decoded shape once, rejects unknown options and `network: false` with a defect, and checks each anchor's SHA-256 pin without decoding again. Its trust store is built with the same pin check as `trustStoreLayer`, which now decodes the source and then runs that check.
