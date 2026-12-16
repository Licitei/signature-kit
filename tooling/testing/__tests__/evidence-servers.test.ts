import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { localEvidenceServers } from "../evidence-servers.js";

const run = promisify(execFile);
const requests = 260;

const workspace = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-tsa-isolation-"))),
  (path) => Effect.promise(() => rm(path, { force: true, recursive: true })),
);

const timestampQuery = (dir: string) =>
  Effect.promise(async () => {
    const data = join(dir, "data.bin");
    const query = join(dir, "query.tsq");
    await writeFile(data, "timestamp isolation");
    await run("openssl", ["ts", "-query", "-data", data, "-sha256", "-cert", "-out", query]);
    return new Uint8Array(await readFile(query));
  });

const timestamp = (dir: string, tsaUrl: string, query: Uint8Array<ArrayBuffer>, index: number) =>
  Effect.promise(async () => {
    const response = await fetch(tsaUrl, {
      method: "POST",
      headers: { "content-type": "application/timestamp-query" },
      body: query,
    });
    const reply = join(dir, `reply-${index}.tsr`);
    await writeFile(reply, new Uint8Array(await response.arrayBuffer()));
    const { stdout } = await run("openssl", ["ts", "-reply", "-in", reply, "-text"]);
    return {
      status: /^Status: (.+)$/m.exec(stdout)?.[1],
      serial: /^Serial number: (.+)$/m.exec(stdout)?.[1],
    };
  });

it.live(
  "grants concurrent timestamp requests with distinct serial numbers past serial 255",
  () =>
    Effect.gen(function* () {
      const dir = yield* workspace;
      const { tsaUrl } = yield* localEvidenceServers;
      const query = yield* timestampQuery(dir);
      const replies = yield* Effect.forEach(
        Array.from({ length: requests }, (_, index) => index),
        (index) => timestamp(dir, tsaUrl, query, index),
        { concurrency: 32 },
      );
      expect(replies.map(({ status }) => status)).toEqual(
        Array.from({ length: requests }, () => "Granted."),
      );
      expect(new Set(replies.map(({ serial }) => serial)).size).toBe(requests);
    }).pipe(Effect.scoped),
  60_000,
);
