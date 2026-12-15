import { expect, it } from "vitest";
import type { Plugin } from "vite";
import signatureKit from "@signature-kit/browser/vite";

it("configures Vite workers and WASM without excluding Effect", () => {
  const plugin = signatureKit() satisfies Plugin;
  expect(plugin.config()).toEqual({
    optimizeDeps: { exclude: ["@signature-kit/browser", "@signature-kit/engine"] },
    worker: { format: "es" },
    assetsInclude: ["**/*.wasm"],
  });
});
