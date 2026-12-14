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

export const promiseBoundaryModules: readonly string[] = [
  "packages/engine/src/wasm/promise.ts",
  "packages/engine/src/wasm/node.ts",
  "packages/engine/src/promise.ts",
  "packages/browser/src/promise.ts",
];

export const directiveScopes = {
  run: [docsPathPrefix, ...promiseBoundaryModules],
  provide: [docsPathPrefix],
  "string-secret": [docsPathPrefix, ...promiseBoundaryModules],
} satisfies Record<string, readonly string[]>;
export type DirectiveKind = keyof typeof directiveScopes;

export const nodeBoundaryModules: readonly string[] = ["packages/engine/src/wasm/node.ts"];

export const allowedEffectProvideSites: Record<string, readonly string[]> = {
  "packages/engine/src/wasm/node.ts": [
    "nodeFileSystemLayer",
    "nodeEngineLayer",
    "nodePdfBaseLayer",
    "nodePdfEngineLayer",
  ],
  "packages/engine/src/promise.ts": ["SecureRandom.layerWebCrypto", "FetchHttpClient.layer"],
  "packages/engine/src/engine.ts": ["SecureRandom.layerWebCrypto"],
  "packages/browser/src/client.ts": ["RpcClient.layerProtocolWorker", "BrowserWorker.layer"],
  "packages/browser/src/signing-pool.ts": ["RpcClient.layerProtocolWorker", "BrowserWorker.layer"],
  "packages/browser/src/telemetry-otlp.ts": ["Resource.layer"],
  "packages/browser/src/worker-server.ts": [
    "pdfVerificationLayer",
    "composeBrowserLayer",
    "fontLibraryBrowserLayer",
    "PdfCore,",
    "ComposeRuntime,",
    "FontLibrary,",
    "Parsers,",
  ],
  "packages/browser/src/signing-helper-server.ts": [
    "RpcServer.layerProtocolWorkerRunner",
    "BrowserWorkerRunner.layer",
    "Layer.succeed",
    "webCryptoLayer",
  ],
  "packages/browser/src/signing-worker-server.ts": ["unavailableHandlersLayer"],
  "packages/browser/src/local-worker-runtime.ts": [
    "BrowserKeyValueStore.layerIndexedDb",
    "indexedDbWorkerLayer",
    "localTelemetryLayer",
    "Layer.succeed",
    "RpcServer.layerProtocolWorkerRunner",
    "BrowserWorkerRunner.layer",
    "webCryptoLayer",
  ],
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
