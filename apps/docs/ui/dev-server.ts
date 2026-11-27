import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { createServer, type Plugin } from "vite";
import { uiVitePlugins } from "./vite.config";

const docsRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const devAssets = {
  scripts: ["/ui/entry.client.ts"],
  styles: [],
  modulePreloads: [],
};

const readBody = async (request: NodeJS.ReadableStream) => {
  const chunks: Array<Uint8Array> = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};

const ssrDev = (): Plugin => ({
  name: "signaturekit-docs-ssr-dev",
  configureServer(server) {
    return () => {
      server.middlewares.use((request, response) => {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        response.once("close", cancel);
        const run = async () => {
          const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
          const headers = new Headers();
          for (const [key, value] of Object.entries(request.headers)) {
            if (value === undefined) continue;
            headers.set(key, Array.isArray(value) ? value.join(", ") : value);
          }
          const hasBody = request.method !== "GET" && request.method !== "HEAD";
          const loaded = await server.ssrLoadModule("/ui/entry.server.ts");
          const handleServerRequest: typeof import("./entry.server").handleServerRequest =
            loaded.handleServerRequest;
          const notFoundHtml: string = loaded.notFoundHtml;
          // [allow-run: dev server boundary — vite-loaded SSR module driven per request]
          const handled = await Effect.runPromise(
            handleServerRequest(
              new Request(url, {
                method: request.method,
                headers,
                signal: controller.signal,
                ...(hasBody === true ? { body: await readBody(request) } : {}),
              }),
              devAssets,
            ),
          );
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
          response.writeHead(
            handled.status,
            Object.fromEntries(handled.headers.entries()),
          );
          response.end(request.method === "HEAD" ? undefined : body);
        };
        run()
          .catch((error) => {
            if (!response.destroyed) {
              console.error(error);
              response.writeHead(500).end();
            }
          })
          .finally(() => response.removeListener("close", cancel));
      });
    };
  },
});

const server = await createServer({
  root: docsRoot,
  configFile: false,
  appType: "custom",
  worker: { format: "es" },
  envPrefix: ["VITE_", "WAKU_PUBLIC_"],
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
