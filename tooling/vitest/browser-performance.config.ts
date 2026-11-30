import { createReadStream } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";
import browser from "./browser.config.ts";
import { sampleRuntimeMemory, writeBenchmark } from "./benchmark-command.ts";

declare module "vitest" {
  interface ProvidedContext {
    bookBrowserEnabled: boolean;
    bookBrowserModes: ReadonlyArray<string> | undefined;
    bookBrowserTrials: number;
  }
}

const bookSource = process.env.SIGNATURE_KIT_BOOK_BROWSER_PDF;

export default defineConfig({
  ...browser,
  ...(bookSource === undefined
    ? {}
    : {
        server: {
          ...browser.server,
          headers: {
            ...browser.server?.headers,
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp",
          },
        },
        plugins: [
          {
            name: "signature-kit-book-corpus",
            configureServer(server) {
              server.middlewares.use("/__signature-kit-book.pdf", (request, response) => {
                const address = request.socket.remoteAddress;
                if (
                  address !== "127.0.0.1" &&
                  address !== "::1" &&
                  address !== "::ffff:127.0.0.1"
                ) {
                  response.writeHead(403).end();
                  return;
                }
                const source = createReadStream(bookSource);
                source.on("error", () => response.destroy());
                response.setHeader("Content-Type", "application/pdf");
                response.setHeader("Cache-Control", "no-store");
                response.on("close", () => source.destroy());
                source.pipe(response);
              });
            },
          },
        ],
      }),
  test: {
    ...browser.test,
    provide: {
      ...browser.test?.provide,
      bookBrowserEnabled: bookSource !== undefined,
      bookBrowserModes: process.env.SIGNATURE_KIT_BOOK_BROWSER_MODES?.split(","),
      bookBrowserTrials: Number(process.env.SIGNATURE_KIT_BOOK_BROWSER_TRIALS ?? 9),
    },
    include: ["packages/**/*.performance.browser.test.*"],
    exclude: configDefaults.exclude,
    globalSetup: [
      ...[browser.test?.globalSetup ?? []].flat(),
      "tooling/vitest/benchmark-worker-bundle.ts",
    ],
    browser: {
      ...browser.test?.browser,
      commands: { ...browser.test?.browser?.commands, sampleRuntimeMemory, writeBenchmark },
    },
  },
});
