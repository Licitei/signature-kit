import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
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
});

const Step = Schema.Struct({
  id: Schema.optional(Schema.String),
  if: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const Permissions = Schema.Record(Schema.String, Schema.String);
const Workflow = Schema.Struct({
  permissions: Schema.optional(Permissions),
  jobs: Schema.Record(
    Schema.String,
    Schema.Struct({
      if: Schema.optional(Schema.String),
      needs: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
      uses: Schema.optional(Schema.String),
      with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
      permissions: Schema.optional(Permissions),
      steps: Schema.optional(Schema.Array(Step)),
    }),
  ),
});
const Action = Schema.Struct({ runs: Schema.Struct({ steps: Schema.Array(Step) }) });

const readYaml = async <S extends Schema.ConstraintDecoder<unknown>>(path: string, schema: S) =>
  Effect.runPromise(Schema.decodeUnknownEffect(schema)(parse(await readFile(path, "utf8"))));
const readRelease = () => readYaml(".github/workflows/release.yml", Workflow);
const readChecks = () => readYaml(".github/workflows/checks.yml", Workflow);
const readSetup = () => readYaml(".github/actions/setup/action.yml", Action);
const readBuilds = () => readYaml(".github/actions/package-builds/action.yml", Action);
const readChromium = () => readYaml(".github/actions/chromium/action.yml", Action);

const scriptOf = (steps: ReadonlyArray<typeof Step.Type> | undefined, id: string): string => {
  const script = steps?.find((step) => step.id === id)?.run;
  if (script === undefined) throw new Error(`No step "${id}" with a script.`);
  return script;
};

const runScript = (script: string, cwd: string, env: Record<string, string>) =>
  spawnSync("bash", ["-e", "-c", script], {
    cwd,
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  });

const suites = {
  build: "build",
  static: "static",
  test: "unit",
  performance: "performance",
  "browser-packages": "packages",
  "browser-docs": "docs",
  rust: "rust",
  kani: "kani",
};

const selectSuites = async (env: Record<string, string>) => {
  const script = scriptOf((await readChecks()).jobs.changes?.steps, "filter");
  const root = await createTempWorkspace();
  const output = join(root, "output");
  expect(runScript(script, root, { GITHUB_OUTPUT: output, ...env }).status).toBe(0);
  return Object.fromEntries(
    (await readFile(output, "utf8"))
      .trim()
      .split("\n")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
};

const aggregate = async (
  release: boolean,
  selected: Record<string, string>,
  results: Record<string, string>,
) => {
  const script = scriptOf((await readChecks()).jobs.ci?.steps, "verdict");
  const needs = {
    changes: { result: results.changes ?? "success", outputs: selected },
    ...Object.fromEntries(
      Object.entries(suites).map(([job, output]) => [
        job,
        {
          result: results[job] ?? (selected[output] === "true" ? "success" : "skipped"),
          outputs: {},
        },
      ]),
    ),
  };
  return runScript(script, process.cwd(), {
    NEEDS: JSON.stringify(needs),
    RELEASE: release ? "true" : "",
  }).status;
};

describe("Release workflow", () => {
  it("gives the npm identity only to the publish job", async () => {
    const { jobs, permissions } = await readRelease();
    expect(permissions).toEqual({});
    const writers = Object.entries(jobs).flatMap(([name, job]) =>
      Object.values(job.permissions ?? {}).includes("write") ? [name] : [],
    );
    expect(writers).toEqual(["publish"]);
    expect(jobs.publish?.permissions).toEqual({
      contents: "write",
      "id-token": "write",
      "pull-requests": "read",
    });
    const commands = jobs.publish?.steps?.flatMap((step) =>
      step.run === undefined ? [] : [step.run],
    );
    expect(commands).toEqual(["bun run release publish"]);
    expect(jobs.publish?.steps?.at(-1)?.run).toBe("bun run release publish");
  });

  it("always publishes after the plan and the full checks of the same run", async () => {
    const { jobs } = await readRelease();
    expect(jobs.publish?.needs).toEqual(["plan", "validate"]);
    expect(jobs.publish?.if).toBe("github.ref == 'refs/heads/main'");
    expect(jobs.validate).toMatchObject({
      needs: "plan",
      uses: "./.github/workflows/checks.yml",
    });
    expect(jobs.validate?.with).toEqual({ release: true, performance: true });
    expect(jobs.validate?.if).toBeUndefined();
    expect(jobs.plan?.steps?.flatMap((step) => step.run ?? [])).toEqual([
      "bun run release check-publish",
      "bun run release publish --dry-run",
    ]);
  });

  it("selects every suite except Kani for a release", async () => {
    const inputs = (await readRelease()).jobs.validate?.with;
    const { kani_crates, ...selected } = await selectSuites({
      EVENT: "workflow_dispatch",
      INPUT_PERFORMANCE: inputs?.performance === true ? "true" : "",
      INPUT_KANI: inputs?.kani === true ? "true" : "",
    });
    expect(kani_crates).toBe("");
    expect(selected).toEqual({
      ...Object.fromEntries(Object.values(suites).map((output) => [output, "true"])),
      kani: "false",
    });
  });

  it("fails the checks unless every selected suite succeeded", async () => {
    const { ci, ...others } = (await readChecks()).jobs;
    expect(ci?.needs).toEqual(Object.keys(others));
    expect(Object.keys(others)).toEqual(["changes", ...Object.keys(suites)]);

    const all = Object.fromEntries(Object.values(suites).map((output) => [output, "true"]));
    const selected = { ...all, kani: "false" };
    for (const release of [true, false]) {
      expect(await aggregate(release, selected, {})).toBe(0);
      expect(await aggregate(release, all, {})).toBe(0);
      expect(await aggregate(release, all, { kani: "skipped" })).toBe(1);
      expect(await aggregate(release, {}, {})).toBe(1);
      for (const job of ["changes", ...Object.keys(suites)]) {
        for (const result of ["skipped", "failure", "cancelled"]) {
          if (job === "kani" && result === "skipped") continue;
          expect(await aggregate(release, selected, { [job]: result }), `${job} ${result}`).toBe(1);
        }
      }
    }
    const docsOnly = { ...selected, rust: "false", performance: "false" };
    expect(await aggregate(false, docsOnly, {})).toBe(0);
    expect(await aggregate(true, docsOnly, {})).toBe(1);
  });

  it("pins every external action that a release runs to a commit", async () => {
    const [release, checks, ...actions] = await Promise.all([
      readRelease(),
      readChecks(),
      readSetup(),
      readChromium(),
      readBuilds(),
    ]);
    const jobs = [...Object.values(release.jobs), ...Object.values(checks.jobs)];
    const uses = [
      ...jobs.flatMap((job) => [job.uses, ...(job.steps ?? []).map((step) => step.uses)]),
      ...actions.flatMap((action) => action.runs.steps.map((step) => step.uses)),
    ].filter((name) => name !== undefined && !name.startsWith("./"));
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.filter((name) => !/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/.test(name ?? ""))).toEqual([]);
  });

  it("restores no cache in the jobs that build or publish a release", async () => {
    const [release, checks, setup] = await Promise.all([readRelease(), readChecks(), readSetup()]);
    const unguarded = (steps: ReadonlyArray<typeof Step.Type> | undefined, guard: string) =>
      (steps ?? []).filter(
        (step) =>
          /^(?:actions|Swatinem)\/[\w-]*cache@/.test(step.uses ?? "") &&
          !(step.if ?? "").includes(guard),
      );
    expect(unguarded(setup.runs.steps, "inputs.fresh != 'true'")).toEqual([]);
    expect(unguarded(checks.jobs.build?.steps, "!inputs.release")).toEqual([]);
    expect(unguarded(release.jobs.publish?.steps, "never")).toEqual([]);
    const setups = [
      ...(checks.jobs.build?.steps ?? []),
      ...(release.jobs.plan?.steps ?? []),
      ...(release.jobs.publish?.steps ?? []),
    ].filter((step) => step.uses === "./.github/actions/setup");
    expect(setups.map((step) => step.with?.fresh)).toEqual([
      "${{ inputs.release }}",
      "true",
      "true",
    ]);
  });

  it("tests and publishes one sealed archive of the package builds", async () => {
    const [release, checks] = await Promise.all([readRelease(), readChecks()]);
    const jobs = { ...checks.jobs, publish: release.jobs.publish };
    const using = (action: RegExp | string) =>
      Object.entries(jobs).flatMap(([name, job]) =>
        (job?.steps ?? []).flatMap((step) =>
          (typeof action === "string" ? step.uses === action : action.test(step.uses ?? ""))
            ? [[name, step.with]]
            : [],
        ),
      );
    expect(using(/^actions\/download-artifact@/)).toEqual([]);
    expect(using(/^actions\/upload-artifact@/)).toEqual([
      ["build", expect.objectContaining({ path: "${{ runner.temp }}/package-dist.tar" })],
    ]);
    const sealed = { sha256: "${{ needs.build.outputs.dist-sha256 }}" };
    expect(using("./.github/actions/package-builds")).toEqual([
      ["static", sealed],
      ["test", sealed],
      ["performance", sealed],
      ["browser-packages", sealed],
      ["browser-docs", sealed],
      ["publish", { sha256: "${{ needs.validate.outputs.dist-sha256 }}" }],
    ]);
  });

  it("unpacks exactly the package builds whose digest the build job reported", async () => {
    const [builds, checks] = await Promise.all([readBuilds(), readChecks()]);
    const seal = scriptOf(checks.jobs.build?.steps, "dist");
    const unseal = scriptOf(builds.runs.steps, "unpack");
    const root = await createTempWorkspace();
    const temp = join(root, "temp");
    const output = join(root, "output");
    const built = join(root, "built");
    const consumer = join(root, "consumer");
    const run = (script: string, cwd: string, sha256 = "") =>
      runScript(script, cwd, { RUNNER_TEMP: temp, GITHUB_OUTPUT: output, DIST_SHA256: sha256 })
        .status;
    await mkdir(temp);
    for (const name of ["engine", "browser"]) {
      const dist = join(built, "packages", name, "dist");
      await mkdir(dist, { recursive: true });
      await writeFile(join(dist, "index.js"), name);
      await writeFile(join(dist, ".hidden"), name);
      await chmod(join(dist, "index.js"), 0o755);
      await mkdir(join(consumer, "packages", name), { recursive: true });
    }
    expect(run(seal, built)).toBe(0);
    const sha256 = /^sha256=([0-9a-f]{64})$/m.exec(await readFile(output, "utf8"))?.[1];
    const archive = join(temp, "package-dist.tar");
    const sealed = await readFile(archive);

    await writeFile(archive, Buffer.concat([sealed, Buffer.from("tampered")]));
    expect(run(unseal, consumer, sha256)).not.toBe(0);
    await writeFile(archive, sealed);
    expect(run(unseal, consumer)).not.toBe(0);
    expect(existsSync(join(consumer, "packages/engine/dist"))).toBe(false);

    expect(run(unseal, consumer, sha256)).toBe(0);
    for (const name of ["engine", "browser"]) {
      const dist = join(consumer, "packages", name, "dist");
      expect(await readFile(join(dist, "index.js"), "utf8")).toBe(name);
      expect(await readFile(join(dist, ".hidden"), "utf8")).toBe(name);
      expect((await stat(join(dist, "index.js"))).mode & 0o100).toBe(0o100);
    }
  });
});
