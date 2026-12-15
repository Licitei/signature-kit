#!/usr/bin/env bun

import { runPdfCoreAbiChecks } from "./src/pdf-core-abi";
import { runDeclarativeChecks } from "./src/runner";
import { runRustZeroDepsChecks } from "./src/rust-zero-deps";
import { checkWasmBoundary } from "./src/wasm-boundary";
import { runWasmExportChecks } from "./src/wasm-exports";
import { runWasmTraceCatalogChecks } from "./src/wasm-trace-catalog";

checkWasmBoundary();
const declarativeFailed = runDeclarativeChecks();
const abiFailed = runPdfCoreAbiChecks();
const rustZeroDepsFailed = runRustZeroDepsChecks();
const wasmExportsFailed = runWasmExportChecks();
const wasmTraceCatalogFailed = runWasmTraceCatalogChecks();
if (
  declarativeFailed ||
  abiFailed ||
  rustZeroDepsFailed ||
  wasmExportsFailed ||
  wasmTraceCatalogFailed
) {
  process.exit(1);
}
