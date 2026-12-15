import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { Effect, Schema } from "effect";
import { createReleaseProject, runReleaseCli } from "./tegami.mts";

const temporaryRoots: string[] = [];
const originalCi = process.env.CI;

const createTempWorkspace = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "signature-kit-tegami-"));
  temporaryRoots.push(root);
  await mkdir(join(root, "packages", "fixture"), { recursive: true });
  await mkdir(join(root, "apps", "docs", "content", "changelog"), {
    recursive: true,
  });
  await writeFile(
    join(root, "package.json"),
    `${JSON.stringify({
      name: "fixture-root",
      private: true,
      workspaces: ["packages/*"],
    })}\n`,
  );
  await writeFile(
    join(root, "packages", "fixture", "package.json"),
    `${JSON.stringify({
      name: "@fixture/package",
      version: "1.0.0",
      publishConfig: { access: "public" },
    })}\n`,
  );
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  return root;
};

const writeChangelog = async (root: string): Promise<void> => {
  await mkdir(join(root, ".tegami"), { recursive: true });
  await writeFile(
    join(root, ".tegami", "fixture.md"),
    '---\npackages:\n  "@fixture/package": patch\n---\n\n## Fixed release\n\nRelease fixture.\n',
  );
};
const missingPackagesRegistry = (root: string) =>
  Effect.gen(function* () {
    const requests: string[] = [];
    const server = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const server = createServer((request, response) => {
          requests.push(request.url ?? "");
          response.writeHead(404).end();
        });
        server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
      }),
      (server) =>
        Effect.callback<void>((resume) => {
          server.close(() => resume(Effect.void));
          server.closeAllConnections();
        }),
    );
    const address = server.address();
    if (address === null || typeof address === "string") {
      return yield* Effect.die("The registry server has no TCP address.");
    }
    yield* Effect.promise(() =>
      writeFile(join(root, ".npmrc"), `registry=http://127.0.0.1:${address.port}/\n`),
    );
    return requests;
  });

const resetProcessState = (): void => {
  process.exitCode = undefined;
  if (originalCi === undefined) {
    delete process.env.CI;
  } else {
    process.env.CI = originalCi;
  }
};

afterEach(async () => {
  resetProcessState();
  for (const root of temporaryRoots) {
    await rm(root, { recursive: true, force: true });
  }
  temporaryRoots.length = 0;
});

describe("Tegami release guards", () => {
  it("rewrites an incompatible internal 0.x range and versions its dependent", async () => {
    const root = await createTempWorkspace();
    const dependencyDirectory = join(root, "packages", "dependency");
    const dependentManifest = join(root, "packages", "fixture", "package.json");
    await mkdir(dependencyDirectory);
    await writeFile(
      join(dependencyDirectory, "package.json"),
      JSON.stringify({ name: "@fixture/dependency", version: "0.1.0" }),
    );
    await writeFile(
      dependentManifest,
      JSON.stringify({
        name: "@fixture/package",
        version: "1.0.0",
        dependencies: { "@fixture/dependency": "^0.1.0" },
      }),
    );
    await mkdir(join(root, ".tegami"));
    await writeFile(
      join(root, ".tegami", "dependency.md"),
      '---\npackages:\n  "@fixture/dependency": minor\n---\n\n## Update dependency\n',
    );

    await (await createReleaseProject(root).draft()).apply();

    expect(JSON.parse(await readFile(dependentManifest, "utf8"))).toMatchObject({
      version: "1.0.1",
      dependencies: { "@fixture/dependency": "^0.2.0" },
    });
  });

  it("rejects publishing when no lock exists", async () => {
    const root = await createTempWorkspace();
    const project = createReleaseProject(root);

    await runReleaseCli(project, ["publish", "--dry-run"]);

    expect(process.exitCode).toBe(1);
  });

  it("rejects replacing a pending lock", async () => {
    const root = await createTempWorkspace();
    await writeChangelog(root);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* missingPackagesRegistry(root);
          const project = createReleaseProject(root);
          yield* Effect.promise(async () => (await project.draft()).apply());
          yield* Effect.promise(() => runReleaseCli(project, ["version"]));
        }),
      ),
    );

    expect(process.exitCode).toBe(1);
  });

  it("validates a generated plan before the publish command", async () => {
    const root = await createTempWorkspace();
    await writeChangelog(root);
    delete process.env.CI;
    const { status, requests } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const requests = yield* missingPackagesRegistry(root);
          const project = createReleaseProject(root);
          yield* Effect.promise(async () => (await project.draft()).apply());
          yield* Effect.promise(() => runReleaseCli(project, ["publish", "--dry-run"]));
          const { status } = yield* Effect.promise(() => project.getPublishStatus());
          return { status, requests };
        }),
      ),
    );

    expect(process.exitCode).toBeUndefined();
    expect(requests).toContain(`/${encodeURIComponent("@fixture/package")}`);
    expect(status).toBe("pending");
  });

  it("keeps the parseable workflow gates ordered before real publish", async () => {
    const workflow = await Effect.runPromise(
      Schema.decodeUnknownEffect(
        Schema.Struct({
          permissions: Schema.Struct({
            contents: Schema.Literal("write"),
            "id-token": Schema.Literal("write"),
          }),
          jobs: Schema.Struct({
            validate: Schema.Struct({ uses: Schema.Literal("./.github/workflows/checks.yml") }),
            release: Schema.Struct({
              needs: Schema.Literal("validate"),
              steps: Schema.Array(Schema.Struct({ run: Schema.optional(Schema.String) })),
            }),
          }),
        }),
      )(parse(await readFile(".github/workflows/release.yml", "utf8"))),
    );
    const commands = workflow.jobs.release.steps.flatMap((step) =>
      step.run === undefined ? [] : [step.run],
    );
    const gates = [
      "bun run build",
      "bun run check:ts",
      "bun run pack:npm",
      "bun run release check-publish",
      "bun run release publish --dry-run",
      "bun run release publish",
    ];
    const positions = gates.map((command) => commands.indexOf(command));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(commands).not.toContain("bun run release version");
  });
});
