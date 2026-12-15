---
packages:
  "@signature-kit/engine":
    replay:
      - exit-prerelease(npm:@signature-kit/engine)
---

## Disposable PKCS#12 instances, reclaimed WebAssembly memory, opt-in asset loading and sparse spreadsheets

PKCS#12 files open in a fresh codecs WebAssembly instance that is zero-filled and dropped after each call, so a trap never leaves a PFX or password in a shared instance. Codecs, parsers, compose and PDF core instances are reference counted: an instance that traps is replaced on the next call, and an idle instance is released after 30 seconds. Node layers compile each WebAssembly file once per process, and browser loaders stream-compile with a fallback when the server sends `application/wasm` with parameters or a generic content type.

Compose assets (`loadImage`, `createFontFamily`, `loadFontFamily`) no longer fetch URLs by default. `data:` URLs, bytes, `Blob` values and async loaders keep working. Provide `httpResourceLoaderLayer({ maxBytes })` with an `HttpClient` to load http(s) URLs, or `nodeResourceLoaderLayer` from `@signature-kit/engine/node` to load `file:` URLs. Redirects are not followed and responses above `maxBytes` fail.

`evidenceFetcherHttpLayer` and the ICP-Brasil host filter reject loopback, private, link-local and `localhost` hosts with the `blockedHost` code. Provide `networkPolicyLayer({ allowPrivateHosts: true })` to allow them, for example for a local test server.

`xlsxRows` returns an `Effect` and fails with `limitExceeded` when the dense view would exceed `maxCells` (default 1,000,000). `xlsxSparseRows` iterates the populated cells only. `@signature-kit/engine/cades` resolves only under the `node` export condition. RSA A1 keys use their real modulus length, and `stampConfig(preset)` keeps the preset name for `pdf.signed` events.
