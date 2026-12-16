#!/usr/bin/env bun

import { join, resolve } from "node:path";
import { checkSnippets, defaultSources } from "./src/snippets";

const root = resolve(import.meta.dirname, "../..");
const { checked, fragments, failures } = checkSnippets({
  root,
  sources: defaultSources(root),
  workDirectory: join(root, ".cache/doc-snippets"),
});
failures.forEach((failure) => {
  console.error(`${failure.source}:${failure.line}: ${failure.message}`);
});
console.info(
  `doc snippets: ${checked} type-checked, ${fragments} excluded as fragment, ${failures.length} error(s)`,
);
if (failures.length > 0) process.exit(1);
