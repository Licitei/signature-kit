export const checkedExtensions: Record<string, true> = {
  ".cjs": true,
  ".js": true,
  ".json": true,
  ".jsx": true,
  ".mjs": true,
  ".mdx": true,
  ".ts": true,
  ".tsx": true,
};

export const skippedSegments: Record<string, true> = {
  ".next": true,
  dist: true,
  "dist-ui": true,
  node_modules: true,
  outputs: true,
  target: true,
};
export const skippedSuffixes: readonly string[] = [".d.ts", ".tsbuildinfo", "README.md"];

export const vendoredPathPattern = /(?:^|\/)apps\/docs\/ui\/fluid\//;

export const packageToolingPathPattern = /(?:^|\/)packages\/[^/]+\/(?:scripts|bench)\//;

export const roots = ["packages", "apps/docs", "tooling"];

export const docsPathPrefix = "apps/docs/";
export const toolingPathPrefix = "tooling/";

export const directiveScopes = {
  run: [docsPathPrefix],
  provide: [docsPathPrefix],
  "string-secret": [docsPathPrefix],
} satisfies Record<string, readonly string[]>;
export type DirectiveKind = keyof typeof directiveScopes;

export const nodeBoundaryModules: readonly string[] = [
  "packages/engine/src/wasm/node.ts",
  "packages/engine/src/wasm/node-vision.ts",
];

export const lazyChunkBoundaries: Record<string, readonly string[]> = {
  "packages/browser/src/observability.ts": ["./observability-otlp.js"],
};

export const allowedEffectProvideSites: Record<string, readonly string[]> = {
  "packages/engine/src/wasm/node.ts": [
    "nodeFileSystemLayer",
    "nodeEngineLayer",
    "nodePdfEngineLayer",
  ],
  "packages/engine/src/wasm/node-vision.ts": ["NodeFileSystem.layer"],
  "packages/engine/src/engine.ts": ["SecureRandom.layerWebCrypto"],
  "packages/engine/src/wasm/instance.ts": ["FetchHttpClient.layer"],
  "packages/browser/src/client.ts": ["RpcClient.layerProtocolWorker", "BrowserWorker.layer"],
  "packages/browser/src/index.ts": ["Layer.provideMerge(clientLayer)", "lifecycleLayer"],
  "packages/browser/src/worker-server.ts": [
    "pdfVerificationLayer",
    "composeBrowserLayer",
    "fontLibraryBrowserLayer",
  ],
  "packages/engine/src/rpc-tools-handlers.ts": ["PdfCore,", "Parsers,"],
  "packages/engine/src/pdf-stamps.ts": ["PdfCore,", "ComposeRuntime,", "FontLibrary,"],
  "packages/browser/src/observability-otlp.ts": ["exporterTransport"],
  "packages/browser/src/local-worker-runtime.ts": [
    "workerObservabilityLayer",
    "RpcServer.layerProtocolWorkerRunner",
    "BrowserWorkerRunner.layer",
    "webCryptoLayer",
  ],
};

export const allowedContextReferences: Record<string, readonly string[]> = {
  "packages/engine/src/events.ts": ["SignatureKitEvents"],
  "packages/engine/src/wasm/config.ts": ["WasmLoadTimeout"],
  "packages/browser/src/lifecycle.ts": ["LifecyclePublisher"],
};

export const pureEffectFnModules: readonly string[] = [
  "packages/engine/src/a1-raw.ts",
  "packages/engine/src/cms/timestamp.ts",
  "packages/engine/src/pdf-contents.ts",
];

export const exactEffectProvideSites: Record<string, readonly string[]> = {
  "packages/browser/src/client.ts": ["connectWorker: Effect.provideContext(context)"],
};

export const contractSuffixes: readonly string[] = [
  "Config",
  "Options",
  "Credentials",
  "Event",
  "Header",
  "Metadata",
  "Policy",
  "Request",
  "Response",
  "Result",
  "Document",
  "Input",
  "Data",
  "Appearance",
];
export const adapterOrPackagePathPrefixes: readonly string[] = ["packages/"];
