import { Cache, Effect, Option } from "effect";
import { Hex } from "effect/encoding";
import { A1Hash } from "./a1-certificate.js";
import { recordCopy } from "./bytes.js";
import { LocalError } from "./rpc-signing.js";
import type { PdfCoreError } from "./wasm/config.js";
import type { SigningPdfCoreService } from "./wasm/pdf-signing-core.js";
type HashBackend = Effect.Effect<Pick<SigningPdfCoreService, "sha2">, PdfCoreError>;

const checkpointMinBytes = 128 * 1024;
const checkpointChunkBytes = 512 * 1024;

type Checkpoint = {
  readonly byteLength: number;
  readonly resume: (
    before: Uint8Array,
    after?: Uint8Array,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, LocalError>;
};

type CheckpointLookup = (
  hash: A1Hash,
  limit: number,
) => Effect.Effect<Checkpoint | undefined, LocalError>;

export const loadRevision = Symbol();
export const prefersCheckpoint = Symbol();

export type RevisionHash = {
  readonly partCount: number;
  readonly worthCheckpointing: boolean;
  readonly state: (hash: A1Hash) => Effect.Effect<Uint8Array | undefined>;
  readonly ready: (hash: A1Hash) => Effect.Effect<Uint8Array | undefined>;
  readonly checkpoint: CheckpointLookup;
  readonly digest: Effect.Effect<string, LocalError>;
  readonly update: (
    hash: A1Hash,
    before: Uint8Array,
    after: Uint8Array,
    native: Effect.Effect<Option.Option<Uint8Array>, LocalError>,
  ) => Effect.Effect<Uint8Array, LocalError>;
};

export const joinParts = (parts: ReadonlyArray<Uint8Array>) => {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
};

const webCryptoDigest = (hash: A1Hash, bytes: Uint8Array<ArrayBuffer>) =>
  Effect.tryPromise({
    try: () => crypto.subtle.digest(hash, bytes),
    catch: () => new LocalError({ code: "digestFailed" }),
  }).pipe(Effect.map((buffer) => new Uint8Array(buffer)));

export const digestByteRange = (
  hash: A1Hash,
  before: Uint8Array,
  after: Uint8Array,
  prefix?: CheckpointLookup,
) =>
  Effect.gen(function* () {
    const checkpoint = yield* prefix?.(hash, before.byteLength) ?? Effect.undefined;
    return checkpoint === undefined
      ? yield* webCryptoDigest(hash, joinParts([before, after]))
      : yield* checkpoint.resume(before.subarray(checkpoint.byteLength), after);
  }).pipe(Effect.withSpan("local.crypto.digest", undefined, { captureStackTrace: false }));

export const makeRevisionHash = Effect.fnUntraced(function* (
  core: HashBackend | undefined,
  parts: ReadonlyArray<Uint8Array<ArrayBuffer>>,
  byteLength: number,
  parent?: RevisionHash,
): Effect.fn.Return<RevisionHash> {
  const active = core !== undefined && byteLength >= checkpointMinBytes ? core : undefined;
  const checkpoints = yield* Cache.makeWith(
    (hash: A1Hash) =>
      Effect.gen(function* () {
        if (active === undefined) return undefined;
        const backend = yield* active.pipe(
          Effect.mapError(() => new LocalError({ code: "digestFailed" })),
        );
        const previous = yield* parent?.state(hash) ?? Effect.undefined;
        let state = previous;
        for (const part of previous === undefined ? parts : parts.slice(parent?.partCount)) {
          for (let offset = 0; offset < part.byteLength; offset += checkpointChunkBytes) {
            yield* Effect.yieldNow;
            const chunk = part.subarray(offset, offset + checkpointChunkBytes);
            state = yield* backend
              .sha2(hash, state, chunk, undefined, false)
              .pipe(Effect.mapError(() => new LocalError({ code: "digestFailed" })));
          }
        }
        return state;
      }).pipe(Effect.withSpan("local.crypto.digestPrefix", { attributes: { byteLength, hash } })),
    { capacity: A1Hash.literals.length },
  );
  const state = (hash: A1Hash) =>
    Cache.get(checkpoints, hash).pipe(Effect.orElseSucceed(() => undefined));
  const ready = Effect.fnUntraced(function* (hash: A1Hash) {
    const cached = yield* Cache.getSuccess(checkpoints, hash);
    if (Option.isSome(cached)) return cached.value;
    const parentState = yield* parent?.ready(hash) ?? Effect.undefined;
    return parentState === undefined ? undefined : yield* state(hash);
  });
  const resume =
    (hash: A1Hash, value: Uint8Array, backend: HashBackend) =>
    (before: Uint8Array, after?: Uint8Array) =>
      backend.pipe(
        Effect.flatMap((core) => core.sha2(hash, value, before, after)),
        Effect.mapError(() => new LocalError({ code: "digestFailed" })),
      );

  const checkpoint: CheckpointLookup = (hash, limit) => {
    if (limit < byteLength) return parent?.checkpoint(hash, limit) ?? Effect.undefined;
    if (active === undefined) return Effect.undefined;
    return ready(hash).pipe(
      Effect.map((value) =>
        value === undefined
          ? undefined
          : {
              byteLength,
              resume: resume(hash, value, active),
            },
      ),
    );
  };
  const update = (
    hash: A1Hash,
    before: Uint8Array,
    after: Uint8Array,
    native: Effect.Effect<Option.Option<Uint8Array>, LocalError>,
  ) =>
    Effect.gen(function* () {
      if (active !== undefined) {
        const cached = yield* ready(hash);
        if (cached !== undefined) return yield* resume(hash, cached, active)(before, after);
        return yield* webCryptoDigest(hash, joinParts([...parts, before, after]));
      }
      const resident = yield* native;
      if (Option.isSome(resident)) return resident.value;
      const joined = joinParts([...parts, before, after]);
      yield* recordCopy("documentJoin", joined.byteLength);
      return yield* webCryptoDigest(hash, joined);
    }).pipe(Effect.withSpan("local.crypto.digest", undefined, { captureStackTrace: false }));
  const digest = yield* Effect.cached(
    Effect.gen(function* () {
      const cached = yield* checkpoint("SHA-256", byteLength);
      if (cached !== undefined) return Hex.encode(yield* cached.resume(new Uint8Array(0)));
      const [first] = parts;
      const direct = parts.length === 1 && first !== undefined ? first : undefined;
      const payload = direct ?? joinParts(parts);
      if (direct === undefined) yield* recordCopy("documentJoin", payload.byteLength);
      return Hex.encode(yield* webCryptoDigest("SHA-256", payload));
    }).pipe(
      Effect.withSpan("local.crypto.documentDigest", undefined, { captureStackTrace: false }),
    ),
  );
  return {
    partCount: parts.length,
    worthCheckpointing: active !== undefined,
    state,
    ready,
    checkpoint,
    digest,
    update,
  };
});
