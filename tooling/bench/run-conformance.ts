import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Effect } from "effect";
import { runWycheproofWebCrypto } from "./wycheproof-webcrypto";

const PINNED = {
  limboCommit: "068418658109075319b041766881190bc9e0c813",
  wycheproofCommit: "c0cfeee0654850a5f407628a00381e6e685227cd",
  safedocsCommit: "68f730ab8c39204844112c499c5707b79878533b",
  formatCorpusCommit: "366f068cec399d0cdfd61fa473de3ab6dc858098",
  qpdfCommit: "ef1d5e746fff340928cbc8ee4dffe82074abbbc7",
  opendataloaderCommit: "7af1d8f4d0c09f51ea1a5c6ba5f66e993286d109",
};

const WYCHEPROOF_FILES = [
  "ecdsa_secp256r1_sha256_test.json",
  "ecdsa_secp384r1_sha384_test.json",
  "ecdsa_secp521r1_sha512_test.json",
  "aes_cbc_pkcs5_test.json",
  "rsa_signature_2048_sha256_test.json",
  "rsa_signature_2048_sha384_test.json",
  "rsa_signature_2048_sha512_test.json",
  "rsa_pss_2048_sha256_mgf1_32_test.json",
  "rsa_pss_2048_sha384_mgf1_48_test.json",
  "rsa_pss_misc_test.json",
];

const runCmd = (command: string, args: ReadonlyArray<string>, cwd?: string): number => {
  const result = spawnSync(command, [...args], {
    cwd,
    stdio: "inherit",
    env: process.env,
  });
  return result.status ?? 1;
};

const fetchCorpora = (cacheRoot: string): number => {
  mkdirSync(join(cacheRoot, "x509-limbo"), { recursive: true });
  mkdirSync(join(cacheRoot, "wycheproof"), { recursive: true });

  const limboPath = join(cacheRoot, "x509-limbo", "limbo.json");
  if (!existsSync(limboPath)) {
    const status = runCmd("curl", [
      "-sSfL",
      `https://raw.githubusercontent.com/C2SP/x509-limbo/${PINNED.limboCommit}/limbo.json`,
      "-o",
      limboPath,
    ]);
    if (status !== 0) {
      return status;
    }
  }

  for (const file of WYCHEPROOF_FILES) {
    const target = join(cacheRoot, "wycheproof", file);
    if (!existsSync(target)) {
      const status = runCmd("curl", [
        "-sSfL",
        `https://raw.githubusercontent.com/C2SP/wycheproof/${PINNED.wycheproofCommit}/testvectors_v1/${file}`,
        "-o",
        target,
      ]);
      if (status !== 0) {
        return status;
      }
    }
  }

  const safedocsDir = join(cacheRoot, "safedocs");
  if (!existsSync(join(safedocsDir, ".git"))) {
    const status = runCmd("git", [
      "clone",
      "--depth",
      "1",
      "https://github.com/pdf-association/safedocs.git",
      safedocsDir,
    ]);
    if (status !== 0) {
      return status;
    }
  }

  const formatCorpusDir = join(cacheRoot, "format-corpus");
  if (!existsSync(join(formatCorpusDir, ".git"))) {
    const cloneStatus = runCmd("git", [
      "clone",
      "--depth",
      "1",
      "--filter=blob:none",
      "--sparse",
      "https://github.com/openpreserve/format-corpus.git",
      formatCorpusDir,
    ]);
    if (cloneStatus !== 0) {
      return cloneStatus;
    }
    const sparseStatus = runCmd("git", [
      "-C",
      formatCorpusDir,
      "sparse-checkout",
      "set",
      "pdfCabinetOfHorrors",
    ]);
    if (sparseStatus !== 0) {
      return sparseStatus;
    }
  }

  const qpdfDir = join(cacheRoot, "qpdf-tests");
  if (!existsSync(join(qpdfDir, ".git"))) {
    const cloneStatus = runCmd("git", [
      "clone",
      "--depth",
      "1",
      "--filter=blob:none",
      "--sparse",
      "https://github.com/qpdf/qpdf.git",
      qpdfDir,
    ]);
    if (cloneStatus !== 0) {
      return cloneStatus;
    }
    const sparseStatus = runCmd("git", [
      "-C",
      qpdfDir,
      "sparse-checkout",
      "set",
      "qpdf/qtest/qpdf",
    ]);
    if (sparseStatus !== 0) {
      return sparseStatus;
    }
  }

  const odlDir = join(cacheRoot, "opendataloader-bench");
  if (!existsSync(join(odlDir, ".git"))) {
    const status = runCmd("git", [
      "clone",
      "--depth",
      "1",
      "https://github.com/opendataloader-project/opendataloader-bench.git",
      odlDir,
    ]);
    if (status !== 0) {
      return status;
    }
  }

  return 0;
};

const main = async (): Promise<number> => {
  const args = process.argv.slice(2);
  const shouldFetch = args.includes("--fetch");
  const suiteIndex = args.indexOf("--suite");
  const suite = suiteIndex >= 0 ? (args[suiteIndex + 1] ?? "all") : "all";
  const cacheRoot =
    process.env.SIGNATURE_KIT_BENCH_CACHE ?? join(homedir(), ".cache", "signature-kit-bench");

  if (shouldFetch) {
    const fetchStatus = fetchCorpora(cacheRoot);
    if (fetchStatus !== 0) {
      return fetchStatus;
    }
  }

  if (suite === "all" || suite === "limbo") {
    const status = runCmd("cargo", [
      "run",
      "--release",
      "--locked",
      "--example",
      "limbo",
      "-p",
      "signature-kit-x509",
      "--",
      join(cacheRoot, "x509-limbo", "limbo.json"),
    ]);
    if (status !== 0) {
      return status;
    }
  }

  if (suite === "all" || suite === "wycheproof") {
    const wycheDir = join(cacheRoot, "wycheproof");
    const rustStatus = runCmd("cargo", [
      "run",
      "--release",
      "--locked",
      "--example",
      "wycheproof",
      "-p",
      "signature-kit-x509",
      "--",
      wycheDir,
    ]);
    if (rustStatus !== 0) {
      return rustStatus;
    }
    const webCryptoBugs = await Effect.runPromise(runWycheproofWebCrypto(wycheDir));
    if (webCryptoBugs > 0) {
      return 1;
    }
  }

  if (suite === "all" || suite === "pdf-torture") {
    const buildStatus = runCmd("cargo", [
      "build",
      "--release",
      "--locked",
      "--example",
      "torture",
      "-p",
      "signature-kit-pdf-core",
    ]);
    if (buildStatus !== 0) {
      return buildStatus;
    }
    const bin = join("target", "release", "examples", "torture");
    for (const cmdArgs of [
      ["torture", join(cacheRoot, "safedocs")],
      ["unicode-passwords", join(cacheRoot, "safedocs")],
      ["torture", join(cacheRoot, "format-corpus", "pdfCabinetOfHorrors")],
      ["torture", join(cacheRoot, "qpdf-tests")],
    ]) {
      const status = runCmd(bin, cmdArgs);
      if (status !== 0) {
        return status;
      }
    }
  }

  if (suite === "all" || suite === "opendataloader") {
    const buildStatus = runCmd("cargo", [
      "build",
      "--release",
      "--locked",
      "--example",
      "torture",
      "-p",
      "signature-kit-pdf-core",
    ]);
    if (buildStatus !== 0) {
      return buildStatus;
    }
    const bin = join("target", "release", "examples", "torture");
    const pdfs = join(cacheRoot, "opendataloader-bench", "pdfs");
    const outFull = join(cacheRoot, "predictions", "signature-kit-full");
    const outBook = join(cacheRoot, "predictions", "signature-kit-book");
    for (const cmdArgs of [
      ["markdown-bench", pdfs, outBook],
      ["markdown-full-bench", pdfs, outFull],
    ]) {
      const status = runCmd(bin, cmdArgs);
      if (status !== 0) {
        return status;
      }
    }
  }

  return 0;
};

if (import.meta.main) {
  const code = await main();
  if (code !== 0) {
    process.exit(code);
  }
}
