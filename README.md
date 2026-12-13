# SignatureKit 2.0

Open-source, Effect-native infrastructure for local digital signatures and PDF processing, maintained by Licitei.

[Documentation](https://www.signature-kit.dev/docs) · [Sign a PDF](https://www.signature-kit.dev/assine-documentos-gratis) · [Verify a signature](https://www.signature-kit.dev/verificar-assinatura-pdf)

## Install

Use Node 24+ and a Vite app. To try v2 before publication, build both packages from this checkout with Bun and Rust (target `wasm32-unknown-unknown`).

```sh
bun install --frozen-lockfile
bun run build
kit="$PWD"
(cd packages/engine && bun pm pack --filename "$kit/engine.tgz")
(cd packages/browser && bun pm pack --filename "$kit/browser.tgz")
```

In your app, install both tarballs together and set `worker: { format: "es" }` in the Vite config.

```sh
npm install /path/to/signature-kit/engine.tgz /path/to/signature-kit/browser.tgz effect@4.2.1
```

## Sign a PDF locally

Pass the PDF and A1 certificate (`.pfx` or `.p12`) as bytes. This example shows the prepared first page on a visible canvas. Have `waitForApproval` resolve to `true` only when the signer approves the preview. Cancellation returns `undefined`.

```ts
import LocalWorker from "@signature-kit/browser/worker?worker";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { paintPage } from "@signature-kit/browser/viewer";
import { Effect, Redacted } from "effect";

export function sign(
  pdf: Uint8Array,
  pfx: Uint8Array<ArrayBuffer>,
  password: string,
  canvas: HTMLCanvasElement,
  waitForApproval: () => Promise<boolean>,
) {
  const program = Effect.gen(function* () {
    const client = yield* LocalClient;
    const source = yield* client.openDocument(pdf);
    const session = yield* client.openA1({
      pfx: Redacted.make(pfx),
      password: Redacted.make(password),
    });
    const prepared = yield* client.preparePdf(source, {
      session,
      field: { kind: "create", name: "A1", page: 0, rect: [36, 36, 236, 96] },
      appearance: { kind: "visible" },
      policy: "icpBrasilAdRbV11",
    });
    yield* paintPage(canvas, { handle: prepared.previewRevision.handle, pageIndex: 0, scale: 1.5 });
    const approved = yield* Effect.promise(waitForApproval);
    if (!approved) return;
    const receipt = yield* client.confirmPdf(prepared.preparationId);
    return yield* client.exportDocument(receipt.signedRevision.handle);
  });
  return Effect.runPromise(program.pipe(Effect.provide(localClientLayer(() => new LocalWorker()))));
}
```

The worker keeps the private key non-extractable and closes when the call finishes, including on cancellation or failure.

## Packages

| Package | Responsibility |
| --- | --- |
| [@signature-kit/engine](packages/engine/README.md) | RPC contract, document revisions, A1 sessions, PAdES/CAdES signing & validation, paginated PDF composition, and Rust/WASM bindings |
| [@signature-kit/browser](packages/browser/README.md) | Browser worker (full and signing-only), helper pool, typed client, offline canvas viewer, and optional OTLP telemetry |

The Cargo workspace under `crates/` contains the zero-dependency Rust engines (`pdf`, `compose`, `font`, `flate`, `crypto`, `der`, `x509`, `cms`, `pkcs12`, `zip`, `vision`, and format readers) and the WebAssembly C ABI in `crates/wasm`.

- [sk-vision on Hugging Face](https://huggingface.co/Licitei/sk-vision) provides Apache-2.0 OCR and page analysis models.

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
