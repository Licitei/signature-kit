import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schema } from "effect";

const WycheproofTestSchema = Schema.Struct({
  tcId: Schema.Finite,
  comment: Schema.optional(Schema.String),
  msg: Schema.String,
  sig: Schema.String,
  result: Schema.Literals(["valid", "invalid", "acceptable"]),
  flags: Schema.optional(Schema.Array(Schema.String)),
});

const WycheproofGroupSchema = Schema.Struct({
  type: Schema.String,
  sha: Schema.optional(Schema.String),
  mgfSha: Schema.optional(Schema.String),
  sLen: Schema.optional(Schema.Finite),
  publicKeyDer: Schema.String,
  tests: Schema.Array(WycheproofTestSchema),
});

const WycheproofFileSchema = Schema.Struct({
  algorithm: Schema.String,
  numberOfTests: Schema.Finite,
  testGroups: Schema.Array(WycheproofGroupSchema),
});

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(new ArrayBuffer(Math.floor(hex.length / 2)));
  bytes.forEach((_, index) => {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  });
  return bytes;
};

const webCryptoHash = (sha: string | undefined): string | undefined => {
  if (sha === "SHA-256" || sha === "SHA-384" || sha === "SHA-512") {
    return sha;
  }
  return undefined;
};

type Outcome =
  | "validPass"
  | "validFail"
  | "invalidReject"
  | "invalidAccept"
  | "skipped"
  | "counted";

const verifyRsaFile = (dir: string, filename: string) =>
  Effect.gen(function* () {
    const parsed = yield* Schema.decodeUnknownEffect(WycheproofFileSchema)(
      JSON.parse(readFileSync(join(dir, filename), "utf8")),
    );
    const outcomes = yield* Effect.forEach(parsed.testGroups, (group) =>
      Effect.gen(function* () {
        const hash = webCryptoHash(group.sha);
        const isPss = group.type === "RsassaPssVerify";
        const mgfOk = !isPss || group.mgfSha === undefined || group.mgfSha === group.sha;
        if (hash === undefined || !mgfOk) {
          return group.tests.map((): Outcome => "skipped");
        }

        const importAlg = isPss ? { name: "RSA-PSS", hash } : { name: "RSASSA-PKCS1-v1_5", hash };
        const spki = hexToBytes(group.publicKeyDer);
        const key = yield* Effect.promise(() =>
          crypto.subtle.importKey("spki", spki, importAlg, false, ["verify"]).then(
            (imported): CryptoKey | undefined => imported,
            (): CryptoKey | undefined => undefined,
          ),
        );
        if (key === undefined) {
          return group.tests.map((tc): Outcome =>
            tc.result === "invalid"
              ? "invalidReject"
              : tc.result === "valid"
                ? "validFail"
                : "counted",
          );
        }

        const verifyAlg = isPss
          ? { name: "RSA-PSS", saltLength: group.sLen ?? 32 }
          : { name: "RSASSA-PKCS1-v1_5" };

        return yield* Effect.forEach(group.tests, (tc) =>
          Effect.gen(function* () {
            const msg = hexToBytes(tc.msg);
            const sig = hexToBytes(tc.sig);
            const verified = yield* Effect.promise(() =>
              crypto.subtle.verify(verifyAlg, key, sig, msg).then(
                (ok) => ok,
                () => false,
              ),
            );
            if (tc.result === "valid") {
              if (verified) return "validPass" satisfies Outcome;
              console.error(`  BUG valid-rejected ${filename} tcId=${tc.tcId}`);
              return "validFail" satisfies Outcome;
            }
            if (tc.result === "invalid") {
              if (!verified) return "invalidReject" satisfies Outcome;
              console.error(`  BUG invalid-accepted ${filename} tcId=${tc.tcId}`);
              return "invalidAccept" satisfies Outcome;
            }
            return "counted" satisfies Outcome;
          }),
        );
      }),
    ).pipe(Effect.map((groups) => groups.flat()));
    const count = (outcome: Outcome) => outcomes.filter((value) => value === outcome).length;
    const total = outcomes.length - count("skipped");
    const validPass = count("validPass");
    const validFail = count("validFail");
    const invalidReject = count("invalidReject");
    const invalidAccept = count("invalidAccept");
    const skipped = count("skipped");

    console.log(
      `${filename.padEnd(38)} total=${String(total).padStart(4)} valid_ok=${String(validPass).padStart(3)} valid_err=${validFail} invalid_rej=${String(invalidReject).padStart(3)} FALSE_ACCEPT=${invalidAccept} skipped=${skipped}`,
    );
    return validFail + invalidAccept;
  });

export const runWycheproofWebCrypto = (dir: string) =>
  Effect.gen(function* () {
    console.log("=== C2SP/Wycheproof WebCrypto RSA PKCS#1 v1.5 & RSA-PSS ===");
    const files = [
      "rsa_signature_2048_sha256_test.json",
      "rsa_signature_2048_sha384_test.json",
      "rsa_signature_2048_sha512_test.json",
      "rsa_pss_2048_sha256_mgf1_32_test.json",
      "rsa_pss_2048_sha384_mgf1_48_test.json",
      "rsa_pss_misc_test.json",
    ];
    const bugs = yield* Effect.reduce(
      files,
      () => 0,
      (total, file) => verifyRsaFile(dir, file).pipe(Effect.map((found) => total + found)),
    );
    console.log(`TOTAL_WEBCRYPTO_RSA_BUGS=${bugs}`);
    return bugs;
  });

if (import.meta.main) {
  const dir = process.argv[2] ?? "/home/yorizel/.cache/signature-kit-bench/wycheproof";
  const bugs = await Effect.runPromise(runWycheproofWebCrypto(dir));
  if (bugs > 0) {
    process.exit(1);
  }
}
