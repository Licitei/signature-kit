#!/usr/bin/env bun

import { runPdfCoreAbiChecks } from "./src/pdf-core-abi";
import { runDeclarativeChecks } from "./src/runner";
import { runRustZeroDepsChecks } from "./src/rust-zero-deps";
import { checkWasmBoundary } from "./src/wasm-boundary";
import { runWasmExportChecks } from "./src/wasm-exports";

checkWasmBoundary();
const declarativeFailed = runDeclarativeChecks();
const abiFailed = runPdfCoreAbiChecks();
const rustZeroDepsFailed = runRustZeroDepsChecks();
const wasmExportsFailed = runWasmExportChecks();
if (declarativeFailed || abiFailed || rustZeroDepsFailed || wasmExportsFailed) {
  process.exit(1);
}
