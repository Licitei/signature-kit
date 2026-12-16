import { execFileSync } from "node:child_process";
import { cp, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { build } from "vite";
import type { Plugin } from "vite";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    bundledWorkerUrl: string;
    bundledSigningWorkerUrl: string;
    otlpMissingSigningWorkerUrl: string;
    otlpStalledSigningWorkerUrl: string;
    probedSigningWorkerUrl: string;
    baselineSigningWorkerUrl: string | undefined;
    bundleSizes: Record<string, Record<string, number>>;
    benchmarkLegacyPfxUrl: string;
    benchmarkBaselineDirectory: string | undefined;
    benchmarkSaveBaselineDirectory: string | undefined;
  }
}

const root = path.resolve(import.meta.dirname, "../..");
const output = path.join(root, ".cache/bench-v2/worker-bundle");
const base = "/__signature-kit-worker-bundle";
const legacyPfxUrl = "/legacy.p12";

const coldBootProbe = (): Plugin => ({
  name: "signature-kit-cold-boot-probe",
  resolveId: (id) => (id === "signature-kit-cold-boot-probe" ? "\0" + id : undefined),
  load: (id) =>
    id === "\0signature-kit-cold-boot-probe"
      ? `
    let hops = 0;
    let timerWaitMs = 0;
    export const probeTimeout = (callback, delay) => {
      if (delay > 0) return setTimeout(callback, delay);
      const scheduledAt = performance.now();
      return setTimeout(() => {
        hops += 1;
        timerWaitMs += performance.now() - scheduledAt;
        callback();
      }, delay);
    };
    export const markEntry = () => {
      const entryMs = performance.now();
      self.addEventListener("message", (event) => {
        if (event.data !== "signature-kit-cold-boot-probe") return;
        event.stopImmediatePropagation();
        event.ports[0].postMessage({ entryMs, timeOrigin: performance.timeOrigin, hops, timerWaitMs });
      });
    };
  `
      : undefined,
  transform(code, id) {
    if (id.endsWith("/effect/dist/Scheduler.js")) {
      return (
        'import { probeTimeout } from "signature-kit-cold-boot-probe";\n' +
        code.replaceAll("setTimeout(", "probeTimeout(")
      );
    }
    if (id.endsWith("/effect/dist/internal/effect.js")) {
      return code.replace("return Date.now();", "return 1796644800000;");
    }
    if (!id.endsWith("/browser/dist/signing-worker.js")) return;
    return (
      'import { markEntry } from "signature-kit-cold-boot-probe";\n' +
      code.replace("BrowserRuntime.runMain(", "markEntry();\nBrowserRuntime.runMain(")
    );
  },
});

export const benchmarkWorkerAssets = (baseline: string | undefined): Plugin => ({
  name: "signature-kit-benchmark-worker-assets",
  configureServer(server) {
    server.middlewares.use(base, (request, response, next) => {
      const { pathname } = new URL(request.url ?? "/", "http://127.0.0.1");
      const legacyPfx = pathname === legacyPfxUrl;
      const asset =
        legacyPfx ||
        /^\/(?:worker|signing-worker|signing-probe|baseline|otlp-missing|otlp-stalled)\/(?:worker\.js|assets\/[\w.-]+\.(?:js|wasm|ttf|otf))$/.test(
          pathname,
        );
      if (!asset) {
        next();
        return;
      }
      const otlpVariant = /^\/(otlp-missing|otlp-stalled)\//.exec(pathname)?.[1];
      if (otlpVariant !== undefined && pathname.includes("/assets/observability-otlp-")) {
        if (otlpVariant === "otlp-missing") response.writeHead(404).end();
        else setTimeout(() => response.destroy(), 60_000).unref();
        return;
      }
      const file =
        pathname.startsWith("/baseline/") && baseline !== undefined
          ? path.join(baseline, pathname.slice("/baseline/".length))
          : path.join(
              output,
              pathname.replace(/^\/otlp-(?:missing|stalled)\//, "/signing-worker/"),
            );
      void readFile(file).then(
        (bytes) => {
          const contentType = pathname.endsWith(".wasm")
            ? "application/wasm"
            : pathname.endsWith(".ttf")
              ? "font/ttf"
              : pathname.endsWith(".otf")
                ? "font/otf"
                : legacyPfx
                  ? "application/x-pkcs12"
                  : "text/javascript";
          response.writeHead(200, {
            "cache-control": "no-store",
            "content-type": contentType,
          });
          response.end(bytes);
        },
        () => response.writeHead(404).end(),
      );
    });
  },
});

const files = async (directory: string): Promise<string[]> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) =>
      entry.isDirectory()
        ? files(path.join(directory, entry.name))
        : [path.join(directory, entry.name)],
    ),
  );
  return nested.flat();
};

const bundle = async (entry: string, directory = entry, plugins: Plugin[] = []) => {
  const outDir = path.join(output, directory);
  await build({
    root,
    base: "./",
    configFile: false,
    plugins,
    logLevel: "error",
    build: {
      outDir,
      emptyOutDir: true,
      target: "chrome111",
      minify: true,
      assetsInlineLimit: 0,
      rollupOptions: {
        input: path.join(root, `packages/browser/dist/${entry}.js`),
        output: { format: "es", entryFileNames: "worker.js" },
        preserveEntrySignatures: false,
      },
    },
  });
  const sizes = await Promise.all(
    (await files(outDir)).map(async (file): Promise<[string, number]> => [
      path.relative(outDir, file).replace(/-[\w-]{8}\./, "."),
      (await stat(file)).size,
    ]),
  );
  return Object.fromEntries(
    sizes.sort(([left], [right]) => String(left).localeCompare(String(right))),
  );
};

export default async function setup(project: TestProject) {
  const { benchmarkBaselineDirectory: baseline, benchmarkSaveBaselineDirectory: saveBaseline } =
    project.getProvidedContext();
  await rm(output, { recursive: true, force: true });
  try {
    const sizes = {
      worker: await bundle("worker"),
      "signing-worker": await bundle("signing-worker"),
    };
    await bundle("signing-worker", "signing-probe", [coldBootProbe()]);
    if (saveBaseline !== undefined)
      await cp(path.join(output, "signing-probe"), saveBaseline, { recursive: true });
    project.provide(
      "baselineSigningWorkerUrl",
      baseline === undefined ? undefined : `${base}/baseline/worker.js`,
    );
    const pem = path.join(output, "legacy.pem");
    try {
      execFileSync("openssl", [
        "pkcs12",
        "-in",
        path.join(root, "tooling/testing/fixtures/local/ecpf.p12"),
        "-passin",
        "pass:changeit",
        "-noenc",
        "-out",
        pem,
      ]);
      execFileSync("openssl", [
        "pkcs12",
        "-export",
        "-legacy",
        "-in",
        pem,
        "-iter",
        "2048",
        "-macalg",
        "sha1",
        "-passout",
        "pass:changeit",
        "-out",
        path.join(output, legacyPfxUrl),
      ]);
    } finally {
      await rm(pem, { force: true });
    }
    project.provide("benchmarkLegacyPfxUrl", base + legacyPfxUrl);
    project.provide("bundledWorkerUrl", `${base}/worker/worker.js`);
    project.provide("bundledSigningWorkerUrl", `${base}/signing-worker/worker.js`);
    project.provide("otlpMissingSigningWorkerUrl", `${base}/otlp-missing/worker.js`);
    project.provide("otlpStalledSigningWorkerUrl", `${base}/otlp-stalled/worker.js`);
    project.provide("bundleSizes", sizes);
    project.provide("probedSigningWorkerUrl", `${base}/signing-probe/worker.js`);
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
  return () => rm(output, { recursive: true, force: true });
}
