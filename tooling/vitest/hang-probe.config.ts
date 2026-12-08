import { appendFileSync } from "node:fs";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";
import base from "./browser-performance.config.ts";
import { armHangDump } from "./hang-dump.ts";

const logFile = process.env.HANG_LOG ?? "/tmp/hang-commands.log";
let seq = 0;
const wrap = (commands: Record<string, (...args: never[]) => unknown>) =>
  Object.fromEntries(
    Object.entries(commands).map(([name, command]) => [
      name,
      async (...args: never[]) => {
        const id = ++seq;
        const started = Date.now();
        const detail = name === "blockLocalRuntimeNetwork" ? JSON.stringify(args[1]) : "";
        appendFileSync(logFile, `${new Date().toISOString()} start ${name}#${id} ${detail}\n`);
        try {
          return await command(...args);
        } finally {
          appendFileSync(
            logFile,
            `${new Date().toISOString()} end ${name}#${id} ${Date.now() - started}ms\n`,
          );
        }
      },
    ]),
  );

export default defineConfig({
  ...base,
  test: {
    ...base.test,
    browser: {
      ...base.test?.browser,
      commands: { ...wrap(base.test?.browser?.commands ?? {}), armHangDump },
      provider: playwright({
        launchOptions: {
          args: process.env.HANG_PROBE_PORT === undefined ? [] : [`--remote-debugging-port=${process.env.HANG_PROBE_PORT}`],
        },
      }),
    },
  },
});
