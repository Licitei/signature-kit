import type { Plugin } from "vitest/config";

const globCall = /\bimport\.meta\.glob\s*[<(]/;

export const globModuleCache = (): Plugin => ({
  name: "signaturekit-glob-module-cache",
  configureVitest({ defineCacheKeyGenerator }) {
    defineCacheKeyGenerator(({ sourceCode }) => (globCall.test(sourceCode) ? false : undefined));
  },
});
