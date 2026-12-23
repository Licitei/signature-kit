import { inflateRawSync, inflateSync } from "node:zlib";

import { flateOps, flateRequest } from "./cases.ts";
import type { Case } from "./cases.ts";
import { openEngine } from "./module.ts";
import type { Answer, Level, ModuleName } from "./module.ts";

/**
 * Where Blood follows the standard and the Rust oracle does not. zlib is the judge: each vector
 * must get zlib's answer from Blood and a different one from Rust, so a corrected oracle or a
 * regressed port both fail here.
 */
const differences = [
  {
    id: "empty-distance-tree",
    standard: "RFC 1951 3.2.7: a block of literals may define no distance code",
    operation: flateOps.inflateZlib,
    raw: false,
    vector: "789c05c08108000000c030d6dd1fe229340aaf02ab",
  },
  {
    id: "empty-distance-tree-bare",
    standard: "RFC 1951 3.2.7: a block of literals may define no distance code",
    operation: flateOps.inflateZlib,
    raw: true,
    vector: "05c08108000000c030d6dd1fe22934",
  },
  {
    id: "preset-dictionary",
    standard: "RFC 1950 2.2: FDICT is followed by a dictionary identifier, not by deflate data",
    operation: flateOps.inflateZlib,
    raw: false,
    vector: "78bb0bd302484b4c4a4a4c4c4c02000aaf02ab",
  },
  {
    id: "window-size",
    standard: "RFC 1950 2.2: CINFO above 7 is not allowed",
    operation: flateOps.inflateZlib,
    raw: false,
    vector: "881c4b4c4a4a4c4c4c02000aaf02ab",
  },
] as const;

const judge = (bytes: Uint8Array, raw: boolean) => {
  try {
    return (raw ? inflateRawSync(bytes) : inflateSync(bytes)).toString("hex");
  } catch {
    return "refused";
  }
};

const heard = (answer: Answer) => {
  if (answer.kind === "ok") return Buffer.from(answer.payload).toString("hex");
  return answer.kind === "failed" && answer.codes[0] === "flate.INVALID_DATA"
    ? "refused"
    : answer.kind;
};

export const verifyDifferences = (level: Level) => {
  const blood = openEngine(level, "flate", "blood");
  const rust = openEngine(level, "flate", "rust");
  const wrong = differences.flatMap(({ id, operation, raw, vector }) => {
    const bytes = new Uint8Array(Buffer.from(vector, "hex"));
    const request = flateRequest(1 << 20, bytes);
    const expected = judge(bytes, raw);
    const ours = heard(blood.run(operation, request));
    const theirs = heard(rust.run(operation, request));
    return ours === expected && theirs !== expected
      ? []
      : [`difference ${id}: zlib ${expected}, blood ${ours}, rust ${theirs}`];
  });
  wrong.forEach((line) => console.log(line));
  console.log(
    `intentional differences: ${differences.length - wrong.length} of ${differences.length} hold`,
  );
  return wrong.length;
};

const lenient: ReadonlyArray<number> = [flateOps.inflateZlib, flateOps.inflateZlibPrefix];

/**
 * The difference that accounts for a disagreement, or none. Both engines refuse empty code-length
 * and literal trees, so when only Rust reports an empty tree it is the distance tree.
 */
export const explain = (
  module: ModuleName,
  entry: Case,
  ours: Answer,
  theirs: Answer,
): string | undefined => {
  if (module !== "flate" || !lenient.includes(entry.operation)) return undefined;
  if (heard(ours) !== "refused")
    return theirs.kind === "failed" && theirs.codes[1] === "empty huffman tree"
      ? "empty-distance-tree"
      : undefined;
  const [method = 0, flags = 0] = entry.request.subarray(8);
  if ((method & 15) !== 8 || ((method << 8) | flags) % 31 !== 0) return undefined;
  if (method >> 4 > 7) return "window-size";
  return (flags & 0x20) === 0 ? undefined : "preset-dictionary";
};
