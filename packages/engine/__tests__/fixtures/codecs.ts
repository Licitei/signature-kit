import * as NodeServices from "@effect/platform-node/NodeServices";
import { codecsFileLayer } from "@signature-kit/engine/wasm/file";
import { Effect, Layer } from "effect";
import { readFile } from "node:fs/promises";

export const codecsTestLayer = codecsFileLayer.pipe(Layer.provide(NodeServices.layer));

const codecsWasm = new URL("../../dist/wasm/codecs.wasm", import.meta.url);

export const codecsModule = Effect.promise(async () =>
  WebAssembly.compile(new Uint8Array(await readFile(codecsWasm))),
);

const MEMORY_SECTION = 5;
const leb = (value: number): number[] =>
  value < 0x80 ? [value] : [(value & 0x7f) | 0x80, ...leb(value >>> 7)];
const readLeb = (bytes: Uint8Array, offset: number): { value: number; next: number } => {
  const byte = bytes[offset] ?? 0;
  if (byte < 0x80) return { value: byte, next: offset + 1 };
  const rest = readLeb(bytes, offset + 1);
  return { value: (byte & 0x7f) + rest.value * 0x80, next: rest.next };
};

export const cappedCodecsModule = (extraPages: number) =>
  Effect.promise(async () => {
    const bytes = new Uint8Array(await readFile(codecsWasm));
    const sections = (offset: number): number[][] => {
      if (offset >= bytes.length) return [];
      const id = bytes[offset] ?? 0;
      const size = readLeb(bytes, offset + 1);
      const end = size.next + size.value;
      if (id !== MEMORY_SECTION) return [Array.from(bytes.subarray(offset, end)), ...sections(end)];
      const count = readLeb(bytes, size.next);
      if (count.value !== 1 || bytes[count.next] !== 0)
        throw new Error("codecs.wasm must declare one memory without a maximum");
      const minimum = readLeb(bytes, count.next + 1);
      const payload = [1, 1, ...leb(minimum.value), ...leb(minimum.value + extraPages)];
      return [[id, ...leb(payload.length), ...payload], ...sections(end)];
    };
    return new WebAssembly.Module(new Uint8Array([...bytes.subarray(0, 8), ...sections(8).flat()]));
  });
