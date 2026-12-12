import { readFile } from "node:fs/promises";
import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { IcpBrasilPadesPolicy } from "../../src/cms/icp-brasil";

const readPolicyFixture = (): Effect.Effect<Uint8Array> =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(new URL("./fixtures/PA_PAdES_AD_RB_v1_1.der", import.meta.url)),
      ),
  );

const contains = (haystack: Uint8Array, needle: Uint8Array) =>
  haystack.some((_, offset) => needle.every((byte, index) => haystack[offset + index] === byte));

describe("ICP-Brasil PAdES policy", () => {
  it.effect("pins the hash and OID published inside the AD-RB v1.1 policy document", () =>
    Effect.gen(function* () {
      const fixture = yield* readPolicyFixture();
      const policy = IcpBrasilPadesPolicy.adRbV11;
      const oid = Uint8Array.of(0x06, 0x08, 0x60, 0x4c, 0x01, 0x07, 0x01, 0x0b, 0x01, 0x01);

      expect(policy.policyHashAlgorithm).toBe("sha256");
      expect(policy.policyHash).toHaveLength(32);
      expect(contains(fixture, policy.policyHash)).toBe(true);
      expect(contains(fixture, oid)).toBe(true);
    }),
  );
});
