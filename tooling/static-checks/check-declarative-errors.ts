#!/usr/bin/env bun

import { runPdfCoreAbiChecks } from "./src/pdf-core-abi";
import { runDeclarativeChecks } from "./src/runner";
import { runRustZeroDepsChecks } from "./src/rust-zero-deps";

const declarativeFailed = runDeclarativeChecks();
const abiFailed = runPdfCoreAbiChecks();
const rustZeroDepsFailed = runRustZeroDepsChecks();
if (declarativeFailed || abiFailed || rustZeroDepsFailed) {
  process.exit(1);
}
