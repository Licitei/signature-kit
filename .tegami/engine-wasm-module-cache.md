---
packages:
  "@signature-kit/engine":
    type: patch
---

## Platform-scoped WebAssembly module cache

Compiled WebAssembly modules are cached by an Effect `Cache` keyed on the URL and the platform that loads it: the `FileSystem`/`Path` services for file loads, the `fetch` implementation for network loads. Two environments that resolve the same URL through different platforms no longer share a module. Modules compiled from the same source are still reused across runtimes. Failed or interrupted loads are not cached, so the next call loads again. Compose engine fetches now go through this cache. Fetch, body consumption and compilation share one abort signal, and unused response bodies are cancelled when a load fails. Bundled font reads are also no longer cached after a failure.
