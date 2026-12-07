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

  const viteManifest: Record<string, { file: string; css?: string[] }> = JSON.parse(
    await readFile(path.join(clientOut, ".vite", "manifest.json"), "utf8"),
  );
  const clientEntry = Object.entries(viteManifest).find(([key]) => key.includes("entry.client"));
  if (clientEntry === undefined) throw new Error("Missing client entry in manifest");
  const assets: PageAssets = {
    scripts: [`/${clientEntry[1].file}`],
    styles: (clientEntry[1].css ?? []).map((file) => `/${file}`),
    modulePreloads: [],
  };

  const serverEntry: typeof ServerEntry = await import(path.join(serverOut, "entry.server.js"));
  const { Effect } = await import("effect");
  const ogBackground = await readFile(path.join(docsRoot, "public/landing/hero-chapada.webp"));
  const written: string[] = [];
  for (const routePath of serverEntry.prerenderPaths()) {
    // [allow-run: build script boundary — vite-built SSR bundle driven from node]
    const html = await Effect.runPromise(serverEntry.renderPage(routePath, assets));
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
      schemaVersion: 1,
      client: "client",
      server: "server",
      serverEntry: "entry.server.js",
      prerendered: written,
    }),
  );
  console.log(`Prerendered ${written.length} pages`);
};

await run();
