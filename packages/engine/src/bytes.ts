import { Context, Effect, Layer, Option, Ref, Schema } from "effect";
import { isDedicatedBuffer } from "./composition/config.js";

export const CopyKind = Schema.Literals([
  "documentJoin",
  "documentCopy",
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

export const copiedBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(bytes);

export const dedicatedBytes = (
  bytes: Uint8Array,
): { readonly bytes: Uint8Array<ArrayBuffer>; readonly copied: boolean } =>
  isDedicatedBuffer(bytes) ? { bytes, copied: false } : { bytes: copiedBytes(bytes), copied: true };

export const detachedContent = (
  bytes: Uint8Array,
): { readonly buffer: ArrayBuffer; readonly copied: boolean } => {
  const owned = dedicatedBytes(bytes);
  return { buffer: owned.bytes.buffer, copied: owned.copied };
};
