# SignatureKit 2.0

Open-source, Effect-native infrastructure for local digital signatures and PDF processing, maintained by Licitei.

A dedicated browser Web Worker owns immutable document revisions and A1 (PKCS#12) sessions with non-extractable WebCrypto keys, backed by zero-dependency Rust engines compiled to WebAssembly (`signature-kit.wasm`, `signature-kit-signing.wasm`, `compose.wasm`, `compose-full.wasm`, `compose-art.wasm`, and `codecs.wasm`).

## Packages

| Package | Responsibility |
| --- | --- |
| [@signature-kit/engine](packages/engine/README.md) | RPC contract, document revisions, A1 sessions, PAdES/CAdES signing & validation, paginated PDF composition, and Rust/WASM bindings |
| [@signature-kit/browser](packages/browser/README.md) | Browser worker (full and signing-only), helper pool, typed client, offline canvas viewer, and optional OTLP telemetry |

The Cargo workspace under `crates/` contains the zero-dependency Rust engines (`pdf`, `compose`, `font`, `flate`, `crypto`, `der`, `x509`, `cms`, `pkcs12`, `zip`, `vision`, and format readers) and the WebAssembly C ABI in `crates/wasm`.

See [docs/v2/ARCHITECTURE.md](docs/v2/ARCHITECTURE.md) for the prepare, preview, confirm, and verification contracts.

## Development

Build the packages before running tests that import their generated `dist/` entry points:

```sh
bun install --frozen-lockfile
bun run build
bun run check
bun run test
bunx playwright install chromium
bun run test:integration:browser
bun run site:build
```

Use `bun run site:dev` for the documentation site and `bun run pack:npm` to verify npm tarballs. Tegami owns package versions and npm trusted publishing.

## License

[MIT](LICENSE).
