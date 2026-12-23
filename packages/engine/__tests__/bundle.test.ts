import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";
import { ComposeFontSchema } from "../dist/compose.js";
import { ComposeFontSchema as RpcFont } from "../dist/contracts/rpc.js";

const dist = resolve(import.meta.dirname, "../dist");

it("keeps error declarations compact and shares the font contract with RPC", async () => {
  const declarations = await readFile(resolve(dist, "errors.d.ts"), "utf8");
  expect(declarations.trimEnd().split("\n").length).toBeLessThan(200);
  expect(ComposeFontSchema).toBe(RpcFont);
});

it("keeps vision out of the error and root graphs and the encoder out of builder bundles", async () => {
  const graph = new Map<string, readonly string[]>();
  const emitted = new Set<string>();
  const entry = resolve(import.meta.dirname, "compose-consumer.js");
  await build({
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "compose-consumer",
        resolveId: (id) => (id === entry ? entry : null),
        load: (id) =>
          id === entry
            ? `
        export { Document, Page, Text, SignatureBlock } from "${dist}/index.js";
        export { DataTable, Facts, PageFooter } from "${dist}/compose.js";
      `
            : null,
        generateBundle(_, bundle) {
          for (const id of this.getModuleIds())
            graph.set(id, this.getModuleInfo(id)?.importedIds ?? []);
          for (const output of Object.values(bundle)) {
            if (output.type === "chunk") for (const id of output.moduleIds) emitted.add(id);
          }
        },
      },
    ],
    build: {
      write: false,
      lib: { entry, formats: ["es"], fileName: "consumer" },
      rolldownOptions: { external: /^effect(\/|$)/ },
    },
  });
  const dependencies = (file: string) => {
    const reachable = new Set([resolve(dist, file)]);
    for (const id of reachable)
      for (const dependency of graph.get(id) ?? []) reachable.add(dependency);
    return reachable;
  };
  expect(dependencies("errors.js")).toContain(resolve(dist, "vision-errors.js"));
  expect(dependencies("index.js")).not.toContain(resolve(dist, "vision.js"));
  expect(dependencies("errors.js")).not.toContain(resolve(dist, "vision.js"));
  expect(emitted).toContain(resolve(dist, "compose-dsl.js"));
  for (const modules of [dependencies("compose-dsl.js"), emitted]) {
    expect(
      [...modules].filter((id) =>
        /\/(?:wasm\/|composition\/(?:encode|runtime|sources)\.js)/.test(id),
      ),
    ).toEqual([]);
  }
});

it.each([
  {
    worker: "tools",
    source: `
      export { codecsPrefetchBrowserLayer, workerModuleLoaderLayer } from "${dist}/wasm/tools-browser.js";
    `,
    engines: ["codecs.wasm", "signature-kit.wasm"],
  },
  {
    worker: "signing",
    source: `
      export {
        codecsPrefetchBrowserLayer,
        composeFromModuleLayer,
        signingWorkerModuleLoaderLayer,
      } from "${dist}/wasm/signing-browser.js";
    `,
    engines: ["codecs.wasm", "parsers.wasm", "signature-kit-signing.wasm"],
  },
])("emits only the engines the $worker worker loads", async ({ source, engines }) => {
  const entry = resolve(import.meta.dirname, "worker-consumer.js");
  const emitted = new Set<string>();
  await build({
    configFile: false,
    logLevel: "silent",
    plugins: [
      {
        name: "worker-consumer",
        resolveId: (id) => (id === entry ? entry : null),
        load: (id) => (id === entry ? source : null),
        generateBundle(_, bundle) {
          for (const output of Object.values(bundle))
            if (output.type === "asset") for (const name of output.names) emitted.add(name);
        },
      },
    ],
    build: {
      write: false,
      assetsInlineLimit: 0,
      rolldownOptions: {
        input: entry,
        external: /^effect(\/|$)/,
        preserveEntrySignatures: "strict",
      },
    },
  });
  expect([...emitted].filter((name) => name.endsWith(".wasm")).sort()).toEqual(engines);
});
