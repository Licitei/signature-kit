import { Match } from "effect";
import type { HashAlgorithm } from "../config.js";
import { sha1 } from "./sha1.js";
import { sha256 } from "./sha256.js";
import { sha384, sha512 } from "./sha512.js";

const blockSize = (alg: HashAlgorithm): number =>
  Match.value(alg).pipe(
    Match.whenOr("sha1", "sha256", () => 64),
    Match.whenOr("sha384", "sha512", () => 128),
    Match.exhaustive,
  );

export const hashBytes = (alg: HashAlgorithm, data: Uint8Array): Uint8Array =>
  Match.value(alg).pipe(
    Match.when("sha1", () => sha1(data)),
    Match.when("sha256", () => sha256(data)),
    Match.when("sha384", () => sha384(data)),
    Match.when("sha512", () => sha512(data)),
    Match.exhaustive,
  );

const normalizeHmacKey = (alg: HashAlgorithm, key: Uint8Array): Uint8Array => {
  const blockLength = blockSize(alg);
  if (key.length <= blockLength) {
    const normalized = new Uint8Array(blockLength);
    normalized.set(key);
    return normalized;
  }
  const hashed = hashBytes(alg, key);
  const normalized = new Uint8Array(blockLength);
  normalized.set(hashed);
  return normalized;
};

export function hmac(alg: HashAlgorithm, key: Uint8Array, data: Uint8Array): Uint8Array {
  const B = blockSize(alg);
  const k = normalizeHmacKey(alg, key);

  const ipad = new Uint8Array(B);
  const opad = new Uint8Array(B);
  for (let i = 0; i < B; i++) {
    ipad[i] = k[i]! ^ 0x36;
    opad[i] = k[i]! ^ 0x5c;
  }

  const inner = new Uint8Array(B + data.length);
  inner.set(ipad);
  inner.set(data, B);
  const innerHash = hashBytes(alg, inner);

  const outer = new Uint8Array(B + innerHash.length);
  outer.set(opad);
  outer.set(innerHash, B);

  return hashBytes(alg, outer);
}
