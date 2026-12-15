import { execFile, spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import {
  access,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { expect, test } from "vitest";

const waitForExit = (child: ChildProcessWithoutNullStreams) =>
  Effect.callback<boolean>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resume(Effect.succeed(true));
      return;
    }
    const finish = (exited: boolean) => {
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      resume(Effect.succeed(exited));
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), 1000);
    child.once("exit", onExit);
    return Effect.sync(() => {
      clearTimeout(timer);
      child.removeListener("exit", onExit);
    });
  });

const child = (command: string, args: string[], cwd: string) =>
  Effect.acquireRelease(
    Effect.sync(() => spawn(command, args, { cwd, env: { ...process.env, PORT: "0" } })),
    (ownedChildProcess) =>
      Effect.gen(function* () {
        if (
          ownedChildProcess.exitCode !== null ||
          ownedChildProcess.signalCode !== null ||
          ownedChildProcess.pid === undefined
        )
          return;
        ownedChildProcess.kill("SIGTERM");
        if (yield* waitForExit(ownedChildProcess)) return;
        ownedChildProcess.kill("SIGKILL");
        if (!(yield* waitForExit(ownedChildProcess))) {
          return yield* Effect.die(
            new Error(`Child ${ownedChildProcess.pid} exit was not confirmed after SIGKILL`),
          );
        }
      }),
  );

const readiness = (server: ChildProcessWithoutNullStreams, timeout = 10000) =>
  Effect.acquireUseRelease(
    Effect.sync(() => createInterface({ input: server.stdout })),
    (lines) =>
      Effect.promise(async (signal) => {
        const controller = new AbortController();
        const requestSignal = AbortSignal.any([signal, controller.signal]);
        const [line] = await Promise.race([
          once(lines, "line", { signal: requestSignal }),
          once(server, "exit", { signal: requestSignal }).then(([code]) => [`Host exited ${code}`]),
        ]).then((result) => {
          controller.abort();
          return result;
        });
        return line;
      }).pipe(
        Effect.flatMap((line) =>
          typeof line === "string" && line.startsWith("Listening on http://")
            ? Effect.succeed(line.replace("Listening on ", "").replace(/\/$/, ""))
            : Effect.fail(`Host readiness failed: ${line}`),
        ),
        Effect.timeout(timeout),
      ),
    (lines) => Effect.sync(() => lines.close()),
  );

test("serves the Effect UI build over HTTP", async () => {
  const root = new URL("../", import.meta.url);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "ui-host-test-"))),
          (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
        );
        const marker = "<!-- static-only fixture marker -->";
        yield* Effect.uninterruptible(
          Effect.promise(async () => {
            await symlink(
              new URL("../../node_modules", root).pathname,
              join(fixture, "node_modules"),
              "dir",
            );
            await mkdir(join(fixture, "ui"), { recursive: true });
            await mkdir(join(fixture, "dist-ui/client"), { recursive: true });
            await copyFile(new URL("ui/host.mjs", root), join(fixture, "ui/host.mjs"));
            await symlink(
              new URL("dist-ui/server", root).pathname,
              join(fixture, "dist-ui/server"),
              "dir",
            );
            await mkdir(join(fixture, "dist-ui/client/assets"), { recursive: true });
            await writeFile(join(fixture, "dist-ui/client/favicon.svg"), "<svg></svg>");
            await mkdir(join(fixture, "dist-ui/client/landing"), { recursive: true });
            await copyFile(
              new URL("public/landing/hero-chapada.webp", root),
              join(fixture, "dist-ui/client/landing/hero-chapada.webp"),
            );
            await writeFile(join(fixture, "dist-ui/client/manifest.json"), "private manifest");
            await writeFile(join(fixture, "dist-ui/client/source.ts"), "private source");
            await writeFile(join(fixture, "outside.json"), "outside sentinel");
            await symlink(
              join(fixture, "outside.json"),
              join(fixture, "dist-ui/client/outside.json"),
            );
            await symlink(
              new URL("dist-ui/server/ui.build.json", root).pathname,
              join(fixture, "dist-ui/client/escape.json"),
            );
            const generated = await readFile(new URL("dist-ui/client/index.html", root), "utf8");
            await writeFile(join(fixture, "dist-ui/client/index.html"), `${generated}${marker}`);
            const assets = [
              ...generated.matchAll(/(?:src="|href="|const entry = ")(\/assets\/[^"]+\.js)"/g),
            ];
            expect(assets.length).toBeGreaterThan(0);
            for (const [, asset = ""] of assets)
              await copyFile(
                new URL(`dist-ui/client${asset}`, root),
                join(fixture, "dist-ui/client", asset),
              );
          }),
        );
        const server = yield* child("bun", ["ui/host.mjs"], fixture);
        const origin = yield* readiness(server);
        yield* Effect.promise(async (signal) => {
          const request = (url: URL | string, options?: RequestInit) =>
            fetch(url, { ...options, signal });
          {
            const response = await request(new URL("/", origin));
            const html = await response.text();
            expect(response.status).toBe(200);
            expect(html).toBe(
              `${await readFile(new URL("dist-ui/client/index.html", root), "utf8")}${marker}`,
            );
            expect(html).toContain("<style>");
            expect(html).not.toContain('rel="stylesheet"');
            expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
            expect(response.headers.get("cache-control")).toBe(
              "public, max-age=0, s-maxage=300, stale-while-revalidate=86400",
            );
            expect(response.headers.get("vary")).toBe("accept-encoding");
            expect(html).not.toContain('rel="modulepreload"');
            expect(html).not.toMatch(/<script type="module" crossorigin src=/);
            expect(html).toContain("Assinatura digital com certificado A1");
            expect(html).toContain(`lang="pt-BR"`);
            expect(html).toContain("data-eui-app");
            const asset = html.match(/const entry = "(\/assets\/[^"]+\.js)";/)?.[1];
            expect(asset).toBeDefined();
            if (asset === undefined) return expect.fail("Missing asset");
            {
              const identity = await request(new URL(asset, origin), {
                headers: { "accept-encoding": "identity" },
              });
              expect(identity.headers.get("content-encoding")).toBeNull();
              expect(identity.headers.get("cache-control")).toBe(
                "public, max-age=31536000, immutable",
              );
              const assetResponse = await request(new URL(asset, origin), {
                headers: { "accept-encoding": "br" },
              });
              expect(assetResponse.headers.get("content-encoding")).toBe("br");
              expect(Number(assetResponse.headers.get("content-length"))).toBeLessThan(
                Number(identity.headers.get("content-length")),
              );
              expect(assetResponse.status).toBe(200);
              expect(assetResponse.headers.get("content-type")).toMatch(/javascript/);
              expect((await assetResponse.text()).length).toBeGreaterThan(0);
              const head = await request(new URL(asset, origin), { method: "HEAD" });
              expect(head.status).toBe(200);
              expect(await head.text()).toBe("");
            }
          }
          const art = await request(new URL("/landing/hero-chapada.webp", origin));
          expect(art.status).toBe(200);
          expect(art.headers.get("content-type")).toBe("image/webp");
          expect(Buffer.from(await art.arrayBuffer())).toEqual(
            await readFile(new URL("public/landing/hero-chapada.webp", root)),
          );
          for (const [path, type] of [
            ["/llms.txt", /text\/plain/],
            ["/robots.txt", /text\/plain/],
            ["/api/search.json?q=certificado", /application\/json/],
          ] satisfies ReadonlyArray<readonly [string, RegExp]>) {
            const agent = await request(new URL(path, origin));
            expect(agent.status, path).toBe(200);
            expect(agent.headers.get("content-type"), path).toMatch(type);
          }
          const negotiated = await request(new URL("/docs", origin), {
            headers: { accept: "text/markdown" },
          });
          expect(negotiated.headers.get("content-type")).toMatch(/text\/markdown/);
          const favicon = await request(new URL("/favicon.svg", origin));
          expect(favicon.status).toBe(200);
          expect(favicon.headers.get("content-type")).toMatch(/image\/svg\+xml/);
          expect(await favicon.text()).toBe("<svg></svg>");
          for (const path of [
            "/escape.json",
            "/outside.json",
            "/%2e%2e%2fserver/ui.build.json",
            "/.vite/manifest.json",
            "/ui.build.json",
            "/manifest.json",
            "/source.ts",
            "/missing.json",
          ]) {
            expect((await request(new URL(path, origin))).status, path).toBe(404);
          }
          const head = await request(new URL("/", origin), { method: "HEAD" });
          expect(head.status).toBe(200);
          expect(await head.text()).toBe("");
          expect(
            (await request(new URL("/assets/%2e%2e%2fserver/ui.build.json", origin))).status,
          ).toBe(404);
          expect((await request(new URL("/assets/%E0%A4%A", origin))).status).toBe(400);
          const missing = await request(new URL("/missing", origin));
          expect(missing.status).toBe(404);
          expect(await missing.text()).toContain("404");
          await rm(join(fixture, "dist-ui/client/index.html"));
          const fallback = await request(new URL("/", origin));
          const fallbackHtml = await fallback.text();
          expect(fallback.status).toBe(200);
          expect(fallbackHtml).toContain("Assinatura digital com certificado A1");
          expect(fallbackHtml).toContain("data-eui-app");
          expect(fallbackHtml).not.toContain(marker);
          expect(fallbackHtml).toContain("<style>");
          expect(fallbackHtml).not.toContain('rel="stylesheet"');
          expect(fallbackHtml).toMatch(/const entry = "\/assets\/[^"]+\.js";/);
          const retiredRoute = await request(new URL("/en-US/docs?q=a", origin));
          expect(retiredRoute.status).toBe(404);
        }).pipe(Effect.timeout(20000));
      }),
    ),
  );
}, 40000);

const scanServerImports = `
const transpiler = new Bun.Transpiler({ loader: "js" });
const found = [];
for (const file of ["server.mjs", "ui/host.mjs"]) {
  for (const entry of transpiler.scanImports(await Bun.file(file).text())) found.push({ file, ...entry });
}
for await (const file of new Bun.Glob("dist-ui/server/**/*.js").scan(".")) {
  for (const entry of transpiler.scanImports(await Bun.file(file).text())) found.push({ file, ...entry });
}
console.log(JSON.stringify(found));
`;

test("the Vercel function boots from its entry and dist-ui alone", async () => {
  const root = new URL("../", import.meta.url);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "ui-function-test-"))),
          (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
        );
        yield* Effect.uninterruptible(
          Effect.promise(async () => {
            await mkdir(join(fixture, "ui"), { recursive: true });
            await mkdir(join(fixture, "dist-ui"), { recursive: true });
            await copyFile(new URL("server.mjs", root), join(fixture, "server.mjs"));
            await copyFile(new URL("ui/host.mjs", root), join(fixture, "ui/host.mjs"));
            await cp(new URL("dist-ui/server", root), join(fixture, "dist-ui/server"), {
              recursive: true,
            });
            await symlink(
              new URL("dist-ui/client", root).pathname,
              join(fixture, "dist-ui/client"),
              "dir",
            );
          }),
        );
        const imports = yield* Effect.promise(
          () =>
            new Promise<string>((done, fail) =>
              execFile(
                "bun",
                ["-e", scanServerImports],
                { cwd: fixture, maxBuffer: 1 << 26 },
                (error, stdout) => (error === null ? done(stdout) : fail(error)),
              ),
            ),
        );
        const scanned = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Array(
              Schema.Struct({ file: Schema.String, path: Schema.String, kind: Schema.String }),
            ),
          ),
        )(imports);
        const unresolved = scanned.filter(
          (entry) =>
            entry.kind !== "require-call" &&
            entry.kind !== "require-resolve" &&
            !entry.path.startsWith(".") &&
            !entry.path.startsWith("/") &&
            !isBuiltin(entry.path),
        );
        expect(unresolved).toEqual([]);
        const server = yield* child("bun", ["server.mjs"], fixture);
        const origin = yield* readiness(server);
        yield* Effect.promise(async (signal) => {
          const request = (url: URL | string, options?: RequestInit) =>
            fetch(url, { ...options, signal });
          for (const path of [
            "/",
            "/assine-documentos-gratis",
            "/docs",
            "/blog",
            "/comprimir-pdf",
          ]) {
            const page = await request(new URL(path, origin));
            expect(page.status, path).toBe(200);
            expect(page.headers.get("content-type"), path).toBe("text/html; charset=utf-8");
            expect(await page.text(), path).toContain("data-eui-app");
          }
          const index = await (await request(new URL("/", origin))).text();
          const asset = index.match(/const entry = "(\/assets\/[^"]+\.js)";/)?.[1];
          if (asset === undefined) return expect.fail("Missing asset");
          const script = await request(new URL(asset, origin), {
            headers: { "accept-encoding": "br" },
          });
          expect(script.status).toBe(200);
          expect(script.headers.get("content-encoding")).toBe("br");
          expect(script.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
          const agent = await request(new URL("/llms.txt", origin));
          expect(agent.status).toBe(200);
          expect(agent.headers.get("content-type")).toMatch(/text\/plain/);
          const missing = await request(new URL("/rota-inexistente", origin));
          expect(missing.status).toBe(404);
          expect(missing.headers.get("content-type")).toBe("text/html; charset=utf-8");
          expect(await missing.text()).toContain("404");
        }).pipe(Effect.timeout(20000));
      }),
    ),
  );
}, 40000);

test("times out a silent child and releases its process and fixture", async () => {
  const { result, pid, fixture } = await Effect.runPromise(
    Effect.gen(function* () {
      const acquired = yield* Deferred.make<{ readonly pid: number; readonly fixture: string }>();
      const result = yield* Effect.result(
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* Effect.acquireRelease(
              Effect.promise(() => mkdtemp(join(tmpdir(), "ui-host-test-"))),
              (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
            );
            const server = yield* child(
              process.execPath,
              ["-e", "setInterval(() => {}, 1000)"],
              fixture,
            );
            yield* Deferred.succeed(acquired, { pid: server.pid ?? 0, fixture });
            yield* readiness(server, 200);
          }),
        ),
      );
      const spawned = yield* Deferred.await(acquired).pipe(Effect.timeout("1 second"));
      return { result, ...spawned };
    }),
  );
  expect(result._tag).toBe("Failure");
  expect(pid).toBeGreaterThan(0);
  expect(() => process.kill(pid, 0)).toThrow();
  await expect(access(fixture)).rejects.toBeDefined();
});

test("interrupting a waiting child releases its process and fixture", async () => {
  const { pid, fixture } = await Effect.runPromise(
    Effect.gen(function* () {
      const acquired = yield* Deferred.make<{ readonly pid: number; readonly fixture: string }>();
      const fiber = yield* Effect.forkChild(
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* Effect.acquireRelease(
              Effect.promise(() => mkdtemp(join(tmpdir(), "ui-host-test-"))),
              (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
            );
            const server = yield* child(
              process.execPath,
              ["-e", "setInterval(() => {}, 1000)"],
              fixture,
            );
            yield* Deferred.succeed(acquired, { pid: server.pid ?? 0, fixture });
            yield* readiness(server);
          }),
        ),
      );
      const spawned = yield* Effect.raceFirst(
        Deferred.await(acquired),
        Fiber.await(fiber).pipe(
          Effect.flatMap(() => Effect.fail("Child ended before acquisition")),
        ),
      ).pipe(Effect.timeout("5 seconds"));
      yield* Fiber.interrupt(fiber);
      return spawned;
    }).pipe(Effect.timeout("10 seconds")),
  );
  expect(() => process.kill(pid, 0)).toThrow();
  await expect(access(fixture)).rejects.toBeDefined();
});

test("releases the fixture when the child exits before readiness", async () => {
  const { result, fixture } = await Effect.runPromise(
    Effect.gen(function* () {
      const acquired = yield* Deferred.make<string>();
      const result = yield* Effect.result(
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* Effect.acquireRelease(
              Effect.promise(() => mkdtemp(join(tmpdir(), "ui-host-test-"))),
              (path) => Effect.promise(() => rm(path, { recursive: true, force: true })),
            );
            yield* Deferred.succeed(acquired, fixture);
            const server = yield* child(process.execPath, ["-e", "process.exit(7)"], fixture);
            yield* readiness(server, 2000);
          }),
        ),
      );
      const fixture = yield* Deferred.await(acquired).pipe(Effect.timeout("1 second"));
      return { result, fixture };
    }),
  );
  expect(result._tag).toBe("Failure");
  await expect(access(fixture)).rejects.toBeDefined();
});
