#!/bin/sh
set -eu

cd ../..

if ! git rev-parse --verify HEAD^ >/dev/null 2>&1; then
  exit 1
fi

if git diff --name-only HEAD^ HEAD | grep -qEv '^(\.github/|\.tegami/|docs/|scripts/|tooling/|README\.md$|AGENTS\.md$|konsistent\.json$|vitest\.config\.ts$|tsconfig\.test\.json$|clippy\.toml$|rustfmt\.toml$|.*(/__tests__/|\.(test|spec)\.[cm]?[jt]sx?$|/CHANGELOG\.md$|/README\.md$)|crates/[^/]+/(tests|fuzz|benches)/)'; then
  exit 1
fi

exit 0
