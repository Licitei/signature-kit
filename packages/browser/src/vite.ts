export const signatureKit = () => ({
  name: "signature-kit",
  config: () => ({
    optimizeDeps: { exclude: ["@signature-kit/browser", "@signature-kit/engine"] },
    worker: { format: "es" } satisfies { format: "es" },
    assetsInclude: ["**/*.wasm"],
  }),
});

export default signatureKit;
