import { bytesEqual } from "../bytes.js";
import type { HashAlgorithm } from "../crypto/config.js";
import type { IcpBrasilPolicy } from "./config.js";

const ICP_BRASIL_AD_RB_V11_POLICY_HASH = Uint8Array.of(
  0x44,
  0xfc,
  0x58,
  0x16,
  0xeb,
  0x2d,
  0x70,
  0x5d,
  0x8c,
  0x8f,
  0x02,
  0x2a,
  0x7f,
  0x93,
  0xb3,
  0xfb,
  0x49,
  0xed,
  0xfa,
  0xe1,
  0xa7,
  0xb9,
  0x14,
  0x9e,
  0xf6,
  0xfa,
  0xb8,
  0x33,
  0xe9,
  0xbb,
  0x63,
  0xf8,
);

const ICP_BRASIL_AD_RB_V11_POLICY_OID = "2.16.76.1.7.1.11.1.1";
const ICP_BRASIL_AD_RB_V11_POLICY_URI = "http://politicas.icpbrasil.gov.br/PA_PAdES_AD_RB_v1_1.der";

export const IcpBrasilPadesPolicy: { readonly adRbV11: IcpBrasilPolicy } = {
  adRbV11: {
    policyOid: ICP_BRASIL_AD_RB_V11_POLICY_OID,
    policyHash: Uint8Array.from(ICP_BRASIL_AD_RB_V11_POLICY_HASH),
    policyHashAlgorithm: "sha256",
    policyUri: ICP_BRASIL_AD_RB_V11_POLICY_URI,
  },
};

export const verifyIcpBrasilPolicyHash = (
  oid: string,
  hashAlgorithm: HashAlgorithm | undefined,
  hash: Uint8Array | undefined,
): boolean | undefined => {
  const known = IcpBrasilPadesPolicy.adRbV11;
  if (oid !== known.policyOid) return undefined;
  return (
    hashAlgorithm === known.policyHashAlgorithm &&
    hash !== undefined &&
    bytesEqual(hash, known.policyHash)
  );
};
