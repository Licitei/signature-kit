import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { defineBrowserCommand } from "@vitest/browser-playwright";
import type { ConsoleMessage, Page } from "playwright";

export type OtlpRequest = {
  readonly path: string;
  readonly body: string;
  readonly cookie: string | null;
  readonly referer: string | null;
  readonly authorization: string | null;
};

declare module "vitest/browser" {
  interface BrowserCommands {
    otlpReceiver: (
      action: "start" | "read" | "stop",
    ) => Promise<{ readonly baseUrl: string; readonly requests: OtlpRequest[] }>;
    captureConsole: (action: "start" | "read" | "stop") => Promise<string[]>;
  }
}

const receivers = new WeakMap<
  Page,
  { readonly server: Server; readonly baseUrl: string; readonly requests: OtlpRequest[] }
>();

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

const listen = () =>
  new Promise<{
    readonly server: Server;
    readonly baseUrl: string;
    readonly requests: OtlpRequest[];
  }>((resolve, reject) => {
    const requests: OtlpRequest[] = [];
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        if (request.method === "POST")
          requests.push({
            path: new URL(request.url ?? "/", "http://127.0.0.1").pathname,
            body: Buffer.concat(chunks).toString("utf8"),
            cookie: request.headers.cookie ?? null,
            referer: request.headers.referer ?? null,
            authorization: request.headers.authorization ?? null,
          });
        response.writeHead(request.method === "OPTIONS" ? 204 : 200, {
          ...cors,
          "content-type": "application/json",
        });
        response.end(request.method === "OPTIONS" ? undefined : "{}");
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (typeof address === "object" && address !== null)
        resolve({ server, baseUrl: `http://127.0.0.1:${address.port}`, requests });
      else server.close(() => reject(new Error("OTLP receiver did not expose a TCP port")));
    });
  });

const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

export const otlpReceiver = defineBrowserCommand(
  async ({ page }, action: "start" | "read" | "stop") => {
    const active = receivers.get(page);
    if (action === "start") {
      if (active !== undefined) await close(active.server);
      const started = await listen();
      receivers.set(page, started);
      return { baseUrl: started.baseUrl, requests: [] };
    }
    if (active === undefined) return { baseUrl: "", requests: [] };
    const snapshot = { baseUrl: active.baseUrl, requests: active.requests.slice() };
    if (action === "stop") {
      receivers.delete(page);
      await close(active.server);
    }
    return snapshot;
  },
);

const consoles = new WeakMap<
  Page,
  { readonly lines: string[]; readonly record: (message: ConsoleMessage) => void }
>();

export const captureConsole = defineBrowserCommand(
  ({ page }, action: "start" | "read" | "stop") => {
    const active = consoles.get(page);
    if (action === "start") {
      if (active !== undefined) page.off("console", active.record);
      const lines: string[] = [];
      const record = (message: ConsoleMessage) => {
        lines.push(message.text());
      };
      consoles.set(page, { lines, record });
      page.on("console", record);
      return [];
    }
    if (action === "stop" && active !== undefined) {
      page.off("console", active.record);
      consoles.delete(page);
    }
    return active?.lines.slice() ?? [];
  },
);
