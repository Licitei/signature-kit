import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCli } from "tegami/cli";
import { github } from "tegami/plugins/github";
import { tegami } from "tegami";

export const createReleaseProject = (cwd = process.cwd()) =>
  Object.assign(
    tegami({
      cwd,
      changelogDir: ".tegami",
      packages: {
        "@signature-kit/engine": { prerelease: "rc" },
        "@signature-kit/browser": { prerelease: "rc" },
      },
      npm: {
        client: "bun",
        onBreakPeerDep: "error",
        trustedPublish: {
          provider: "github",
          workflow: "release.yml",
        },
        updateLockFile: true,
      },
      plugins: [
        github({
          repo: "Licitei/signature-kit",
          versionPr: {
            branch: "tegami/version-packages",
            base: "main",
          },
        }),
      ],
    }),
    { cwd },
  );

export const runReleaseCli = async (
  project: ReturnType<typeof createReleaseProject>,
  argv: readonly string[],
): Promise<void> => {
  const command = argv[0];
  if (command === "version" || command === "publish") {
    const { status, reason } = await project.getPublishStatus();
    if (command === "version" && status === "pending") {
      console.error(reason ?? "A publish lock is already pending.");
      process.exitCode = 1;
      return;
    }
    if (command === "publish" && status !== "pending") {
      console.error("No pending publish plan found.");
      process.exitCode = 1;
      return;
    }
  }
  await createCli(project).parseAsync([...argv]);
  if (command === "version") {
    await syncEngineVersion(project.cwd);
    await syncPackageVersion(project.cwd, "browser");
  }
};

export const syncEngineVersion = (cwd: string) => syncPackageVersion(cwd, "engine");

const syncPackageVersion = async (cwd: string, name: "engine" | "browser"): Promise<void> => {
  const manifestPath = resolve(cwd, `packages/${name}/package.json`);
  if (!existsSync(manifestPath)) return;
  const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
  const version =
    typeof manifest === "object" && manifest !== null && "version" in manifest
      ? manifest.version
      : undefined;
  if (typeof version !== "string") throw new Error(`packages/${name}/package.json has no version.`);
  await writeFile(
    resolve(cwd, `packages/${name}/src/version.ts`),
    `export const ${name.toUpperCase()}_VERSION = ${JSON.stringify(version)};\n`,
  );
};

if (resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1] ?? "")) {
  await runReleaseCli(createReleaseProject(), process.argv.slice(2));
}
