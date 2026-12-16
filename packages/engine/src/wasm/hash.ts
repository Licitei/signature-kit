import { byteParts, inputDataView, inputLength, inputView } from "../byte-input.js";
import { Effect } from "effect";
import type { A1Hash } from "../a1-certificate.js";
import { PdfCoreError, PdfCoreErrorCodeValue, PdfCoreOperationValue } from "./config.js";

const headerBytes = 9;
const algorithms = {
  sha256: {
    wide: 0,
    tag: 1,
    block: 64,
    word: 4,
    digest: 32,
    initial: [
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
      0x5be0cd19,
    ],
  },
  sha384: {
    wide: 1,
    tag: 2,
    block: 128,
    word: 8,
    digest: 48,
    initial: [
      0xcbbb9d5d, 0xc1059ed8, 0x629a292a, 0x367cd507, 0x9159015a, 0x3070dd17, 0x152fecd8,
      0xf70e5939, 0x67332667, 0xffc00b31, 0x8eb44a87, 0x68581511, 0xdb0c2e0d, 0x64f98fa7,
      0x47b5481d, 0xbefa4fa4,
    ],
  },
  sha512: {
    wide: 1,
    tag: 3,
    block: 128,
    word: 8,
    digest: 64,
    initial: [
      0x6a09e667, 0xf3bcc908, 0xbb67ae85, 0x84caa73b, 0x3c6ef372, 0xfe94f82b, 0xa54ff53a,
      0x5f1d36f1, 0x510e527f, 0xade682d1, 0x9b05688c, 0x2b3e6c1f, 0x1f83d9ab, 0xfb41bd6b,
      0x5be0cd19, 0x137e2179,
    ],
  },
} satisfies Record<
  A1Hash,
  {
    wide: number;
    tag: number;
    block: number;
    word: number;
    digest: number;
    initial: readonly number[];
  }
>;

const checkpointPrefix = (
  checkpoint: Uint8Array,
  tag: number,
  block: number,
  checkpointHeader: number,
): Effect.Effect<number, PdfCoreError> => {
  if (inputLength(checkpoint) < checkpointHeader || checkpoint[0] !== tag) {
    return Effect.fail(
      new PdfCoreError({
        code: PdfCoreErrorCodeValue.invalidOptions,
        operation: PdfCoreOperationValue.sha2,
        reason: "The SHA-2 checkpoint format does not match the algorithm.",
      }),
    );
  }
  const prefix = Number(inputDataView(checkpoint).getBigUint64(1));
  return Number.isSafeInteger(prefix) &&
    prefix % block === inputLength(checkpoint) - checkpointHeader
    ? Effect.succeed(prefix)
    : Effect.fail(
        new PdfCoreError({
          code: PdfCoreErrorCodeValue.invalidOptions,
          operation: PdfCoreOperationValue.sha2,
          reason: "The SHA-2 checkpoint has an invalid byte count.",
        }),
      );
};

export const sha2Plan = Effect.fnUntraced(function* (
  hash: A1Hash,
  checkpoint: Uint8Array | undefined,
  before: Uint8Array,
  after: Uint8Array | undefined,
  finalize: boolean,
) {
  const { wide, tag, block, word, digest, initial } = algorithms[hash];
  const stateBytes = 8 * word;
  const checkpointHeader = headerBytes + stateBytes;
  const prefix =
    checkpoint === undefined
      ? 0
      : yield* checkpointPrefix(checkpoint, tag, block, checkpointHeader);
  const tail = prefix % block;
  const data = byteParts(after === undefined ? [before] : [before, after]);
  const deltaBytes = data.totalLength;
  const total = prefix + deltaBytes;
  if (!Number.isSafeInteger(total)) {
    return yield* new PdfCoreError({
      code: PdfCoreErrorCodeValue.limitExceeded,
      operation: PdfCoreOperationValue.sha2,
      reason: "The SHA-2 byte count exceeds the supported range.",
    });
  }
  const contents = tail + deltaBytes;
  const padded = Math.ceil((contents + 1 + 2 * word) / block) * block;
  const compressed = finalize ? padded : contents - (contents % block);
  const allocationBytes = stateBytes + Math.max(contents, compressed);
  return {
    wide,
    stateBytes,
    compressed,
    allocationBytes,
    write: (buffer: Uint8Array) => {
      if (inputLength(buffer) !== allocationBytes) return false;
      if (checkpoint === undefined) {
        const state = inputDataView(buffer);
        for (const [index, value] of initial.entries()) state.setUint32(index * 4, value);
      } else {
        if (inputLength(checkpoint) !== checkpointHeader + tail) return false;
        buffer.set(inputView(checkpoint).subarray(headerBytes));
      }
      if (!data.write(buffer.subarray(stateBytes + tail, stateBytes + contents))) return false;
      if (finalize) {
        const end = stateBytes + contents;
        buffer.fill(0, end);
        buffer[end] = 0x80;
        inputDataView(buffer).setBigUint64(allocationBytes - 8, BigInt(total) * 8n);
      }
      return true;
    },
    read: (buffer: Uint8Array) => {
      if (finalize) return buffer.slice(0, digest);
      const result = new Uint8Array(checkpointHeader + (total % block));
      const view = inputDataView(result);
      view.setUint8(0, tag);
      view.setBigUint64(1, BigInt(total));
      result.set(buffer.subarray(0, stateBytes), headerBytes);
      result.set(buffer.subarray(stateBytes + compressed), checkpointHeader);
      return result;
    },
  };
});
