import { Cache, Duration, Effect, Exit, Option } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { A1Hash } from "./a1-certificate.js";
import { joinBytes, recordCopy } from "./bytes.js";
import { digestAlgorithm } from "./crypto/config.js";
import { LocalError } from "./rpc-signing.js";
import type { PdfCoreError } from "./wasm/config.js";
import type { SigningPdfCoreService } from "./wasm/pdf-bindings.js";
import * as Traced from "./tracing.js";
type HashBackend = Effect.Effect<Pick<SigningPdfCoreService, "sha2">, PdfCoreError>;

const checkpointMinBytes = 128 * 1024;

const successTimeToLive = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(exit) ? Duration.infinity : Duration.zero;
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

export type RevisionBytes = {
  readonly parts: ReadonlyArray<Uint8Array<ArrayBuffer>>;
  readonly byteLength: number;
  readonly hash: RevisionHash;
};

export type RevisionHash = {
  readonly partCount: number;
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

export const makeRevisionHash = Effect.fnUntraced(function* (
  core: HashBackend | undefined,
  digest: Digest.Digest["Service"],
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
        const chunks = (previous === undefined ? parts : parts.slice(parent?.partCount)).flatMap(
          (part) =>
            Array.from({ length: Math.ceil(part.byteLength / checkpointChunkBytes) }, (_, index) =>
              part.subarray(index * checkpointChunkBytes, (index + 1) * checkpointChunkBytes),
            ),
        );
        return yield* Effect.reduce(
          chunks,
          (): Uint8Array | undefined => previous,
          (state, chunk) =>
            Effect.yieldNow.pipe(
              Effect.andThen(backend.sha2(hash, state, chunk, undefined, false)),
              Effect.mapError(() => new LocalError({ code: "digestFailed" })),
            ),
        );
      }).pipe(Traced.withSpan("local.crypto.digestPrefix", { attributes: { byteLength, hash } })),
    { capacity: A1Hash.literals.length, timeToLive: successTimeToLive },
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
      }
      const resident = yield* native;
      if (Option.isSome(resident)) return resident.value;
      const joined = joinBytes([...parts, before, after]);
      yield* recordCopy("documentJoin", joined.byteLength);
      return yield* digest.digest(digestAlgorithm(hash), joined);
    }).pipe(Traced.withSpan("local.crypto.digest", undefined, { captureStackTrace: false }));
  const documentDigest = yield* Effect.cachedWithTTL(
    Effect.gen(function* () {
      const cached = yield* checkpoint("sha256", byteLength);
      if (cached !== undefined) return Hex.encode(yield* cached.resume(new Uint8Array(0)));
      const [first] = parts;
      const direct = parts.length === 1 && first !== undefined ? first : undefined;
      const payload = direct ?? joinBytes(parts);
      if (direct === undefined) yield* recordCopy("documentJoin", payload.byteLength);
      return yield* digest.digestHex(Digest.sha256, payload);
    }).pipe(
      Traced.withSpan("local.crypto.documentDigest", undefined, { captureStackTrace: false }),
    ),
    successTimeToLive,
  );
  return {
    partCount: parts.length,
    state,
    ready,
    checkpoint,
    digest: documentDigest,
    update,
  };
});
