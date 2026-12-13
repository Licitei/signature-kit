import { Result } from "effect";
import { Hex } from "effect/encoding";
import { bytesEqual } from "../bytes.js";
import type { HashAlgorithm } from "../crypto/config.js";
import type { IcpBrasilPolicy } from "./config.js";

const policy = (oid: string, name: string, digest: string): IcpBrasilPolicy => ({
  policyOid: "2.16.76.1.7.1." + oid,
  policyUri: "http://politicas.icpbrasil.gov.br/" + name + ".der",
  policyHashAlgorithm: "sha256",
  policyHash: Result.getOrThrow(Hex.decode(digest)),
});

export const IcpBrasilPadesPolicy = {
  adRbV11: policy(
    "11.1.1",
    "PA_PAdES_AD_RB_v1_1",
    "44fc5816eb2d705d8c8f022a7f93b3fb49edfae1a7b9149ef6fab833e9bb63f8",
  ),
  "AD-RB": policy(
    "11.1.3",
    "PA_PAdES_AD_RB_v1_3",
    "23e4be4b9b362172e4ebb0e72b86a133ece5aad843d8651c6e38a0ba3f08fc60",
  ),
  "AD-RT": policy(
    "12.1.3",
    "PA_PAdES_AD_RT_v1_3",
    "21d6e8d9f85e5626dc71307337a7cabd6ffef8d085038746775cf0ce6ba4d3b5",
  ),
  "AD-RV": policy(
    "13.1.4",
    "PA_PAdES_AD_RC_v1_4",
    "712f18a9f0163c1e90da6ff0b7165543378a18a0f06d3cb21668067cac229bd2",
  ),
  "AD-RA": policy(
    "14.1.4",
    "PA_PAdES_AD_RA_v1_4",
    "ffa9fd474812f6ce63d625679c9ef235a6547b017be941b2c094aa868e67e123",
  ),
};

export const IcpBrasilCadesPolicy = {
  "AD-RB": policy(
    "1.2.4",
    "PA_AD_RB_v2_4",
    "1f3c904c44c392feef447e21faa7a04e85d9c0153346320f557b7042af5dcf13",
  ),
  "AD-RT": policy(
    "2.2.4",
    "PA_AD_RT_v2_4",
    "fa59dca6d9c0e808eb7397b2de800cce5b0e4da2c42e2e5ef2496a2ce6badcb7",
  ),
};

const policies = [...Object.values(IcpBrasilPadesPolicy), ...Object.values(IcpBrasilCadesPolicy)];

export const verifyIcpBrasilPolicyHash = (
  oid: string,
  hashAlgorithm: HashAlgorithm | undefined,
  hash: Uint8Array | undefined,
): boolean | undefined => {
  const known = policies.find((entry) => entry.policyOid === oid);
  return known === undefined
    ? undefined
    : hashAlgorithm === known.policyHashAlgorithm &&
        hash !== undefined &&
        bytesEqual(hash, known.policyHash);
};
