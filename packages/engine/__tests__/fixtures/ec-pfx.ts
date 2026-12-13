import { Effect } from "effect";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const ecPfx = (curve: string) =>
  Effect.acquireUseRelease(
    Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-raw-"))),
    (cwd) =>
      Effect.promise(async () => {
        await run(
          "openssl",
          [
            "req",
            "-newkey",
            "ec",
            "-pkeyopt",
            `ec_paramgen_curve:${curve}`,
            "-nodes",
            "-x509",
            "-days",
            "1",
            "-subj",
            "/CN=Raw Signer",
            "-addext",
            "basicConstraints=CA:FALSE",
            "-keyout",
            "leaf.key",
            "-out",
            "leaf.pem",
          ],
          { cwd },
        );
        await run(
          "openssl",
          [
            "pkcs12",
            "-export",
            "-inkey",
            "leaf.key",
            "-in",
            "leaf.pem",
            "-passout",
            "pass:changeit",
            "-out",
            "leaf.p12",
          ],
          { cwd },
        );
        return new Uint8Array(await readFile(join(cwd, "leaf.p12")));
      }),
    (cwd) => Effect.promise(() => rm(cwd, { recursive: true, force: true })),
  );
