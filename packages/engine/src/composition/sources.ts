import { Effect, Schema, SchemaIssue } from "effect";
import { HttpClient } from "effect/http";
import { ComposeError } from "./config.js";

export type ByteSource = Uint8Array | Blob | string | URL | (() => Promise<Uint8Array>);

const isBytes = Schema.is(Schema.Uint8Array);
const isBlob = Schema.is(Schema.instanceOf(Blob));
const isUrl = Schema.is(Schema.instanceOf(URL));
const protocols = new Set(["http:", "https:", "data:", "blob:"]);

const failed = (reason: string, status?: number) =>
  new ComposeError({
    code: "assetLoadFailed",
    reason,
    ...(status === undefined ? {} : { status }),
  });

const fetchBytes = Effect.fn("fetchBytes")(function* (address: string | URL) {
  const href = String(address);
  if (!URL.canParse(href)) return yield* failed("Asset sources must be bytes, a Blob or a URL");
  const url = new URL(href);
  if (!protocols.has(url.protocol))
    return yield* failed(`Asset URLs must use http, https, data or blob, not ${url.protocol}`);
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const response = yield* client
        .get(url)
        .pipe(
          Effect.mapError(({ reason }) =>
            failed(`Asset request to ${url.protocol} failed with ${reason._tag}`),
          ),
        );
      if (response.status < 200 || response.status >= 300)
        return yield* failed(`Asset request returned HTTP ${response.status}`, response.status);
      const body = yield* response.arrayBuffer.pipe(
        Effect.mapError(() => failed("Asset response body could not be read", response.status)),
      );
      return new Uint8Array(body);
    }),
  );
});

export const loadBytes = Effect.fn("loadBytes")(function* (source: ByteSource) {
  if (isBytes(source)) return source;
  if (isBlob(source))
    return new Uint8Array(
      yield* Effect.tryPromise({
        try: () => source.arrayBuffer(),
        catch: () => failed("Blob bytes could not be read"),
      }),
    );
  if (typeof source === "string" || isUrl(source)) return yield* fetchBytes(source);
  const bytes = yield* Effect.tryPromise({
    try: () => source(),
    catch: () => failed("Asset loader rejected"),
  });
  return isBytes(bytes) ? bytes : yield* failed("Asset loader must resolve to a Uint8Array");
});

export type ImageBatchResolver = (
  sources: ReadonlyArray<string>,
) => Effect.Effect<Readonly<Record<string, Uint8Array>>, ComposeError>;

const ResolvedImages = Schema.Record(Schema.String, Schema.Uint8Array);

export const resolveImageBatch = Effect.fn("resolveImageBatch")(function* (
  sources: Iterable<string>,
  known: Readonly<Record<string, Uint8Array>>,
  resolve: ImageBatchResolver,
) {
  const missing = [...new Set(sources)].filter(
    (source) => !Object.hasOwn(known, source) && !source.startsWith("data:"),
  );
  if (missing.length === 0) return known;
  const resolved = yield* Schema.decodeUnknownEffect(ResolvedImages)(yield* resolve(missing)).pipe(
    Effect.mapError(
      ({ issue }) =>
        new ComposeError({
          code: "invalidDocument",
          reason: `resolveImages must return Uint8Array values keyed by source: ${SchemaIssue.makeFormatterDefault()(issue)}`,
        }),
    ),
  );
  return { ...resolved, ...known };
});
