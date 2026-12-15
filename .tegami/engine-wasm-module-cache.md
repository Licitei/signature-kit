---
packages:
  "@signature-kit/engine":
    type: patch
---

## Platform-scoped WebAssembly module cache

The file and browser engine layers (PDF core, codecs, parsers and compose) now compile WebAssembly modules through a `WasmModules` service backed by an Effect `Cache`. Each layer build owns one cache, and engine layers assembled together share it. Cache keys combine the URL with the platform that loads it: the `FileSystem` and `Path` services for files, the `fetch` implementation for network loads. Two environments that resolve the same URL through different platforms no longer share a module. Failed or interrupted loads are not cached, so the next call loads again.

Compose engine fetches now run fetch, body consumption and compilation under one abort signal and cancel unused response bodies on failure. `compileWasmResponse` streams only for a literal `application/wasm` content type; other content types compile from bytes. Bundled font read failures are no longer cached.
