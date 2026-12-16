import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { createServer, type Plugin } from "vite";
import type { handleServerRequest } from "./entry.server";
import { nodeRequest } from "./node-request";
import { uiVitePlugins } from "./vite.config";

const docsRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const devAssets = {
  scripts: ["/ui/entry.client.ts"],
  styles: [],
  modulePreloads: [],
};

const ssrDev = (): Plugin => ({
  name: "signaturekit-docs-ssr-dev",
  configureServer(server) {
    return () => {
      server.middlewares.use((request, response) => {
        const incoming = nodeRequest(request, response);
        const run = async () => {
          const loaded = await server.ssrLoadModule("/ui/entry.server.ts");
          const handle: typeof handleServerRequest = loaded.handleServerRequest;
          const notFoundHtml: string = loaded.notFoundHtml;
          // [allow-run: dev server boundary — vite-loaded SSR module driven per request]
          const handled = await Effect.runPromise(handle(incoming, devAssets), {
            signal: incoming.signal,
          });
          if (response.destroyed || response.writableEnded) return;
          if (handled === undefined) {
            if (request.method === "GET" || request.method === "HEAD") {
              response.writeHead(404, { "content-type": "text/html; charset=utf-8" });
              response.end(request.method === "HEAD" ? undefined : notFoundHtml);
              return;
            }
            response.writeHead(404).end();
            return;
          }
          const body = Buffer.from(await handled.arrayBuffer());
          if (response.destroyed || response.writableEnded) return;
          response.writeHead(handled.status, Object.fromEntries(handled.headers.entries()));
          response.end(request.method === "HEAD" ? undefined : body);
        };
        run().catch((error) => {
          if (!response.destroyed && !response.headersSent) {
            console.error(error);
            response.writeHead(500).end();
          }
        });
      });
    };
  },
});

const server = await createServer({
  root: docsRoot,
  configFile: false,
  appType: "custom",
  worker: { format: "es" },
  envPrefix: ["VITE_"],
  define: {
    "process.env.VERCEL_PROJECT_PRODUCTION_URL": JSON.stringify(
      process.env.VERCEL_PROJECT_PRODUCTION_URL ?? "",
    ),
  },
  server: {
    host: "0.0.0.0",
    port: Number(process.env.PORT ?? 3001),
    strictPort: true,
  },
  plugins: [...uiVitePlugins(), ssrDev()],
});

await server.listen();
server.printUrls();
