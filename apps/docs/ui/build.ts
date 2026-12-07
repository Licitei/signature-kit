import { build, type InlineConfig } from "vite";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type * as ServerEntry from "./entry.server";
import type { PageAssets } from "./entry.server";
import { renderOgImage } from "./og-image";

const docsRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outRoot = path.join(docsRoot, "dist-ui");
const clientOut = path.join(outRoot, "client");
const serverOut = path.join(outRoot, "server");

const base: InlineConfig = {
  root: docsRoot,
  configFile: false,
  logLevel: "warn",
  worker: { format: "es" },
  envPrefix: ["VITE_"],
};

type ManifestChunk = {
  readonly file: string;
  readonly css?: ReadonlyArray<string>;
  readonly imports?: ReadonlyArray<string>;
};

const staticGraph = (manifest: Record<string, ManifestChunk>, keys: ReadonlyArray<string>) => {
  const seen = new Set<string>();
  const visit = (key: string) => {
    if (seen.has(key) || manifest[key] === undefined) return;
    seen.add(key);
    for (const imported of manifest[key].imports ?? []) visit(imported);
  };
  for (const key of keys) visit(key);
  return [...seen].map((key) => manifest[key]).filter((chunk) => chunk !== undefined);
};

const pageAssets = async (manifest: Record<string, ManifestChunk>) => {
  const entryKey = Object.keys(manifest).find((key) => key.includes("entry.client"));
  if (entryKey === undefined) throw new Error("Missing client entry in manifest");
  const entryGraph = staticGraph(manifest, [entryKey]);
  const styles = [...new Set(entryGraph.flatMap((chunk) => chunk.css ?? []))];
  const assets: PageAssets = {
    scripts: [`/${manifest[entryKey]?.file}`],
    styles: [],
    inlineStyles: await Promise.all(
      styles.map((file) => readFile(path.join(clientOut, file), "utf8")),
    ),
    modulePreloads: [],
  };
  const forRoute = (modules: ReadonlyArray<string>): PageAssets => {
    if (modules.length === 0) return assets;
    for (const key of modules)
      if (manifest[key] === undefined) throw new Error(`Missing route module ${key} in manifest`);
    return {
      ...assets,
      modulePreloads: staticGraph(manifest, [entryKey, ...modules]).map(
        (chunk) => `/${chunk.file}`,
      ),
    };
  };
  return { assets, forRoute };
};

const run = async () => {
  const { uiVitePlugins } = await import("./vite.config");
  await build({
    ...base,
    plugins: uiVitePlugins(),
    build: {
      outDir: clientOut,
      manifest: true,
      rollupOptions: { input: path.join(docsRoot, "ui/entry.client.ts") },
    },
  });
  await build({
    ...base,
    plugins: uiVitePlugins(),
    build: {
      outDir: serverOut,
      ssr: path.join(docsRoot, "ui/entry.server.ts"),
      copyPublicDir: false,
    },
  });

  const viteManifest: Record<string, ManifestChunk> = JSON.parse(
    await readFile(path.join(clientOut, ".vite", "manifest.json"), "utf8"),
  );
  const { assets, forRoute } = await pageAssets(viteManifest);

  const serverEntry: typeof ServerEntry = await import(path.join(serverOut, "entry.server.js"));
  const { Effect } = await import("effect");
  const ogBackground = await readFile(path.join(docsRoot, "public/landing/hero-chapada.webp"));
  const written: string[] = [];
  for (const routePath of serverEntry.prerenderPaths()) {
    const assetsForRoute = forRoute(serverEntry.routeModules(routePath));
    // [allow-run: build script boundary — vite-built SSR bundle driven from node]
    const html = await Effect.runPromise(serverEntry.renderPage(routePath, assetsForRoute));
    const file = path.join(clientOut, ...routePath.split("/").filter(Boolean), "index.html");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, html);
    // [allow-run: build script boundary — Open Graph images rendered with a native canvas]
    const ogImage = await Effect.runPromise(
      renderOgImage(
        {
          title: serverEntry.titleFromHead(html) ?? "SignatureKit",
          section: serverEntry.ogSection(routePath),
        },
        ogBackground,
      ),
    );
    const ogFile = path.join(clientOut, ...serverEntry.ogImagePath(routePath).split("/"));
    await mkdir(path.dirname(ogFile), { recursive: true });
    await writeFile(ogFile, ogImage);
    written.push(routePath);
  }
  // [allow-run: build script boundary — feed artifacts written as static files]
  const artifacts = await Effect.runPromise(serverEntry.feedArtifacts());
  for (const artifactEntry of artifacts) {
    const file = path.join(clientOut, ...artifactEntry.path.split("/").filter(Boolean));
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, artifactEntry.body);
  }
  await writeFile(path.join(clientOut, "404.html"), serverEntry.notFoundHtml);
  await writeFile(
    path.join(serverOut, "ui.build.json"),
    JSON.stringify({
      schemaVersion: 2,
      client: "client",
      server: "server",
      serverEntry: "entry.server.js",
      prerendered: written,
      assets,
    }),
  );
  console.log(`Prerendered ${written.length} pages`);
};

await run();
