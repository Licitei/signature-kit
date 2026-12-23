import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Level = "speed" | "size";
export type Engine = "blood" | "rust";
export type ModuleName = "flate" | "der" | "csv";

type ModuleExports = {
  readonly memory: WebAssembly.Memory;
  readonly sk_alloc: (length: number) => number;
  readonly sk_free: (pointer: number, length: number) => void;
  readonly __blood_last_trap_ptr?: () => number;
  readonly run: (operation: number, pointer: number, length: number) => number;
};

export type Answer =
  | { readonly kind: "ok"; readonly payload: Uint8Array }
  | { readonly kind: "failed"; readonly codes: ReadonlyArray<string> }
  | { readonly kind: "outOfMemory" }
  | { readonly kind: "trap"; readonly message: string; readonly trapKind: number | undefined };

const HEADER_LEN = 8;

export const modulePath = (level: Level, module: ModuleName, engine: Engine) =>
  join(import.meta.dirname, "..", ".cache", level, `${module}.${engine}.wasm`);

export const compile = (path: string) => new WebAssembly.Module(readFileSync(path));

export const instantiate = (compiled: WebAssembly.Module, name: ModuleName): ModuleExports => {
  const { exports } = new WebAssembly.Instance(compiled, {});
  const start = exports["__wasm_call_ctors"];
  if (typeof start === "function") start();
  const run = exports[`${name}_run`];
  return { ...exports, run } as ModuleExports;
};

const readCodes = (payload: Uint8Array): ReadonlyArray<string> => {
  if (payload.length === 0) return [];
  const length = new DataView(payload.buffer, payload.byteOffset).getUint32(0, true);
  return [
    new TextDecoder().decode(payload.subarray(4, 4 + length)),
    ...readCodes(payload.subarray(4 + length)),
  ];
};

export const call = (core: ModuleExports, operation: number, request: Uint8Array): Answer => {
  const pointer = core.sk_alloc(request.length) >>> 0;
  if (pointer === 0) return { kind: "outOfMemory" };
  new Uint8Array(core.memory.buffer, pointer, request.length).set(request);
  try {
    const result = core.run(operation, pointer, request.length) >>> 0;
    if (result === 0) return { kind: "outOfMemory" };
    const view = new DataView(core.memory.buffer);
    const total = view.getUint32(result, true);
    const status = view.getUint32(result + 4, true);
    const payload = new Uint8Array(core.memory.buffer, result, total).slice(HEADER_LEN);
    core.sk_free(result, total);
    core.sk_free(pointer, request.length);
    return status === 0 ? { kind: "ok", payload } : { kind: "failed", codes: readCodes(payload) };
  } catch (error) {
    const record = core.__blood_last_trap_ptr?.() ?? 0;
    return {
      kind: "trap",
      message: String(error),
      trapKind:
        record === 0 ? undefined : new DataView(core.memory.buffer).getUint32(record >>> 0, true),
    };
  }
};

/** One engine of one module. A trapped instance is replaced, as the production host does. */
export const openEngine = (level: Level, name: ModuleName, engine: Engine) => {
  const compiled = compile(modulePath(level, name, engine));
  const state = { core: instantiate(compiled, name) };
  return {
    memoryBytes: () => state.core.memory.buffer.byteLength,
    run: (operation: number, request: Uint8Array): Answer => {
      const answer = call(state.core, operation, request);
      if (answer.kind === "trap") state.core = instantiate(compiled, name);
      return answer;
    },
  };
};

export const u32 = (value: number) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
};

export const i64 = (value: bigint) => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigInt64(0, value, true);
  return bytes;
};

export const concat = (...parts: ReadonlyArray<Uint8Array>) => new Uint8Array(Buffer.concat(parts));

export const text = (value: Uint8Array | string) => {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return concat(u32(bytes.length), bytes);
};
