#!/usr/bin/env bun

import { join, resolve } from "node:path";
import { checkSnippets, defaultSources } from "./src/snippets";

const root = resolve(import.meta.dirname, "../..");
const failures = checkSnippets({
  root,
  sources: defaultSources(root),
  workDirectory: join(root, ".cache/doc-snippets"),
});
failures.forEach((failure) => {
  console.error(`${failure.source}:${failure.line}: ${failure.message}`);
});
if (failures.length > 0) {
  console.error(`doc snippets: ${failures.length} error(s)`);
  process.exit(1);
}
