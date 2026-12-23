import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { readFile } from "node:fs/promises";
import { codecsModule } from "../fixtures/codecs.js";

const manifest = new URL(
  "../../../../crates/pkcs12/tests/fixtures/strictness.manifest",
  import.meta.url,
);

const framed = (value: Buffer) => {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(value.length);
  return Buffer.concat([length, value]);
};

const windows = (secret: Buffer) =>
  Array.from({ length: Math.floor(secret.length / 8) }, (_, index) =>
    Buffer.from(secret.subarray(index * 8, index * 8 + 8)),
  ).flatMap((window) => [window, Buffer.from(window).swap32(), Buffer.from(window).swap64()]);

it.effect("leaves no password or derived key in the linear memory after opening a PFX", () =>
  Effect.gen(function* () {
    const rows = (yield* Effect.promise(() => readFile(manifest, "utf8")))
      .trim()
      .split("\n")
      .map((row) => row.split(" "));
    const [, , password = "", pfx = ""] = rows.find(([, name]) => name === "valid") ?? [];
    const secrets = rows.filter(([kind]) => kind === "secret");
    const module = yield* codecsModule;
    const instance = yield* Effect.promise(() => WebAssembly.instantiate(module, {}));
    const { memory, sk_alloc, codecs_pkcs12_open, codecs_wipe } = instance.exports;
    if (
      !(memory instanceof WebAssembly.Memory) ||
      typeof sk_alloc !== "function" ||
      typeof codecs_pkcs12_open !== "function" ||
      typeof codecs_wipe !== "function"
    )
      return expect.unreachable("codecs.wasm lacks the PKCS#12 exports");
    const request = Buffer.concat([framed(Buffer.from(pfx, "hex")), framed(Buffer.from(password))]);
    const input = Number(sk_alloc(request.length));
    Buffer.from(memory.buffer).set(request, input);
    const output = Number(codecs_pkcs12_open(input, request.length));
    const opened = Buffer.from(memory.buffer);
    expect(opened.readUInt32LE(output + 4)).toBe(0);
    codecs_wipe(input, request.length);
    codecs_wipe(output, opened.readUInt32LE(output));

    const residue = Buffer.from(memory.buffer);
    expect(secrets).toHaveLength(4);
    expect(
      secrets.flatMap(([, , label, hex = ""]) =>
        windows(Buffer.from(hex, "hex")).some((window) => residue.includes(window)) ? [label] : [],
      ),
    ).toEqual([]);
  }),
);
