import { Context, Effect, Layer, Option, Ref, Schema } from "effect";

export const CopyKind = Schema.Literals([
  "documentJoin",
  "documentCopy",
  "helperHandoff",
  "byteRange",
  "cmsContent",
]);
export type CopyKind = typeof CopyKind.Type;

const emptyCopies = (): Map<CopyKind, number> =>
  new Map(CopyKind.literals.map((kind) => [kind, 0]));

export class ByteCopies extends Context.Service<
  ByteCopies,
  {
    readonly record: (kind: CopyKind, bytes: number) => Effect.Effect<void>;
    readonly read: Effect.Effect<ReadonlyMap<CopyKind, number>>;
  }
>()("@signature-kit/engine/ByteCopies") {}

export const byteCopiesLayer = Layer.effect(
  ByteCopies,
  Effect.gen(function* () {
    const counts = yield* Ref.make(emptyCopies());
    return ByteCopies.of({
      record: (kind, bytes) =>
        bytes <= 0
          ? Effect.void
          : Ref.update(counts, (current) => {
              const next = new Map(current);
              next.set(kind, (next.get(kind) ?? 0) + 1);
              return next;
            }),
      read: Ref.get(counts),
    });
  }),
);

export const recordCopy = (kind: CopyKind, bytes: number) =>
  Effect.serviceOption(ByteCopies).pipe(
    Effect.flatMap((slot) =>
      Option.isNone(slot) || bytes <= 0 ? Effect.void : slot.value.record(kind, bytes),
    ),
  );

const objectTag = (value: unknown) => Object.prototype.toString.call(value);

export const isUint8Array = (value: unknown): value is Uint8Array =>
  ArrayBuffer.isView(value) && objectTag(value) === "[object Uint8Array]";

export const isArrayBufferBytes = (bytes: Uint8Array): bytes is Uint8Array<ArrayBuffer> =>
  objectTag(bytes.buffer) === "[object ArrayBuffer]";

export const ArrayBufferBytes = Schema.declare(
  (value: unknown): value is Uint8Array<ArrayBuffer> =>
    isUint8Array(value) && isArrayBufferBytes(value),
  { identifier: "Uint8Array<ArrayBuffer>" },
);

export const joinedBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
};

export const sharedBytes = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const [part] = parts;
  return parts.length === 1 && part !== undefined && isArrayBufferBytes(part)
    ? part
    : joinedBytes(parts);
};

export const joinedCopyLength = (parts: ReadonlyArray<Uint8Array>): number => {
  const [part] = parts;
  return parts.length === 1 && part !== undefined && isArrayBufferBytes(part)
    ? 0
    : parts.reduce((length, piece) => length + piece.byteLength, 0);
};

export const copiedBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);

export const dedicatedBytes = (
  bytes: Uint8Array,
): { readonly bytes: Uint8Array<ArrayBuffer>; readonly copied: boolean } =>
  isArrayBufferBytes(bytes) &&
  bytes.byteOffset === 0 &&
  bytes.byteLength === bytes.buffer.byteLength
    ? { bytes, copied: false }
    : { bytes: copiedBytes(bytes), copied: true };

export const detachedContent = (
  bytes: Uint8Array<ArrayBuffer>,
): { readonly buffer: ArrayBuffer; readonly copied: boolean } =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? { buffer: bytes.buffer, copied: false }
    : { buffer: bytes.slice().buffer, copied: true };
