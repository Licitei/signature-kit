import {
  ByteSize,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Result,
  Schema,
  SchemaIssue,
  Stream,
} from "effect";
import { Base64 } from "effect/encoding";
import { HttpClient } from "effect/http";
import { TimeoutMillisSchema } from "../cms/config.js";
import {
  checkUrl,
  NetworkPolicy,
  NetworkPolicyError,
  withManualRedirects,
} from "../network-policy.js";
import { Cursor } from "../cursor.js";
import { ComposeError, composeLimits } from "./config.js";
import * as Traced from "../tracing.js";

export type ByteSource = Uint8Array | Blob | string | URL | Effect.Effect<Uint8Array, ComposeError>;

const formatIssue = SchemaIssue.makeFormatterDefault();

const isBytes = Schema.is(Schema.Uint8Array);
const isBlob = Schema.is(Schema.instanceOf(Blob));
const isUrl = Schema.is(Schema.instanceOf(URL));

const failed = (reason: string, status?: number) =>
  new ComposeError({
    code: "assetLoadFailed",
    reason,
    ...(status === undefined ? {} : { status }),
  });

const networkFailure = ({ code }: NetworkPolicyError) =>
  failed(
    code === "blockedHost"
      ? "Asset URLs must not target private or loopback hosts"
      : "Asset host could not be resolved",
  );

export type ResourceLoaderService = {
  readonly load: (url: URL) => Effect.Effect<Uint8Array, ComposeError>;
};

export class ResourceLoader extends Context.Service<ResourceLoader, ResourceLoaderService>()(
  "@signature-kit/engine/ResourceLoader",
) {}

export const HttpResourceLoaderOptionsSchema = Schema.Struct({
  maxBytes: Schema.Int.check(Schema.isGreaterThan(0)),
  timeoutMillis: Schema.optional(TimeoutMillisSchema),
});
export type HttpResourceLoaderOptions = typeof HttpResourceLoaderOptionsSchema.Type;

export const httpResourceLoaderLayer = (options: HttpResourceLoaderOptions) =>
  Layer.effect(
    ResourceLoader,
    Effect.gen(function* () {
      const { maxBytes, timeoutMillis = 30_000 } = yield* Schema.decodeUnknownEffect(
        HttpResourceLoaderOptionsSchema,
      )(options).pipe(Effect.orDie);
      const timeout = Duration.millis(timeoutMillis);
      const client = HttpClient.withScope(withManualRedirects(yield* HttpClient.HttpClient));
      const policy = yield* NetworkPolicy;
      const load = Effect.fn(function* (url: URL) {
        if (url.protocol !== "http:" && url.protocol !== "https:")
          return yield* failed(`Asset URLs must use http or https, not ${url.protocol}`);
        if (url.username !== "" || url.password !== "")
          return yield* failed("Asset URLs must not carry credentials");
        return yield* checkUrl(policy, url).pipe(
          Effect.mapError(networkFailure),
          Effect.andThen(
            Effect.scoped(
              Effect.gen(function* () {
                const response = yield* client
                  .get(url)
                  .pipe(
                    Effect.mapError(({ reason }) =>
                      reason._tag === "TransportError" &&
                      Schema.is(NetworkPolicyError)(reason.cause)
                        ? networkFailure(reason.cause)
                        : failed(`Asset request to ${url.protocol} failed with ${reason._tag}`),
                    ),
                  );
                if (response.status < 200 || response.status >= 300)
                  return yield* failed(
                    `Asset request returned HTTP ${response.status}`,
                    response.status,
                  );
                return yield* response.stream.pipe(
                  Stream.mapError(() =>
                    failed("Asset response body could not be read", response.status),
                  ),
                  Stream.limitBytes(ByteSize.bytes(maxBytes), () =>
                    Stream.fail(failed(`Asset response exceeds ${maxBytes} bytes`)),
                  ),
                  Stream.mkUint8Array,
                );
              }),
            ),
          ),
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () => Effect.fail(failed(`Asset request timed out after ${timeoutMillis} ms`)),
          }),
        );
      }, Traced.withSpan("ResourceLoader.http"));
      return { load };
    }),
  );

const hexValue = (code: number | undefined) => {
  if (code === undefined) return -1;
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
};

const percentDecode = (text: string): Uint8Array => {
  const encoded = new TextEncoder().encode(text);
  const decoded = new Uint8Array(encoded.length);
  const read = new Cursor();
  const written = new Cursor();
  while (read.position < encoded.length) {
    const index = read.position;
    const high = encoded[index] === 37 ? hexValue(encoded[index + 1]) : -1;
    const low = high < 0 ? -1 : hexValue(encoded[index + 2]);
    decoded[written.position] = low >= 0 ? high * 16 + low : (encoded[index] ?? 0);
    read.advance(low >= 0 ? 3 : 1);
    written.advance();
  }
  return decoded.slice(0, written.position);
};

const dataUrlBytes = (href: string): Result.Result<Uint8Array, ComposeError> => {
  const comma = href.indexOf(",");
  if (comma < 0) return Result.fail(failed("Data URLs must contain a comma"));
  const body = href.slice(comma + 1);
  if (!/;base64$/i.test(href.slice(0, comma))) return Result.succeed(percentDecode(body));
  const text = body.includes("%") ? new TextDecoder("latin1").decode(percentDecode(body)) : body;
  return Result.mapError(Base64.decode(text.replace(/\s+/g, "")), () =>
    failed("Data URL base64 payload is malformed"),
  );
};

export const imageLabel = (source: string) =>
  source.length > 120 ? `${source.slice(0, 120)}…` : source;

const dataUrlSize = (href: string, limit: number): number => {
  if (href.length * 3 <= limit) return 0;
  const start = href.indexOf(",") + 1;
  const base64 = /;base64$/i.test(href.slice(0, Math.max(0, start - 1)));
  const read = new Cursor(start);
  const size = new Cursor();
  while (read.position < href.length) {
    const code = href.codePointAt(read.position) ?? 0;
    const high = code === 37 ? hexValue(href.charCodeAt(read.position + 1)) : -1;
    const low = high < 0 ? -1 : hexValue(href.charCodeAt(read.position + 2));
    const value = low < 0 ? code : high * 16 + low;
    read.advance(low >= 0 ? 3 : code > 0xffff ? 2 : 1);
    if (base64) size.advance(value <= 32 || value === 61 ? 0 : 1);
    else size.advance(low >= 0 || code < 0x80 ? 1 : code < 0x800 ? 2 : code <= 0xffff ? 3 : 4);
  }
  return base64 ? Math.floor((size.position * 3) / 4) : size.position;
};

export class InlineImages {
  readonly #remaining = new Cursor(composeLimits.requestBytes);

  decode(source: string): Result.Result<Uint8Array, ComposeError> {
    const image = `Image "${imageLabel(source)}"`;
    const limit = Math.min(composeLimits.assetBytes, this.#remaining.position);
    if (dataUrlSize(source, limit) > limit)
      return Result.fail(
        new ComposeError({
          code: "invalidDocument",
          reason: `${image} exceeds the limit of 64 MiB per image or 128 MiB for all images`,
        }),
      );
    return Result.mapBoth(dataUrlBytes(source), {
      onFailure: ({ reason }) =>
        new ComposeError({ code: "unsupportedImage", reason: `${image}: ${reason}` }),
      onSuccess: (bytes) => {
        this.#remaining.advance(-bytes.length);
        return bytes;
      },
    });
  }
}

const urlBytes = Effect.fn(function* (address: string | URL) {
  const href = String(address);
  if (!URL.canParse(href)) return yield* failed("Asset sources must be bytes, a Blob or a URL");
  const url = new URL(href);
  if (url.protocol === "data:") return yield* Effect.fromResult(dataUrlBytes(url.href));
  const loader = yield* Effect.serviceOption(ResourceLoader);
  return yield* Option.match(loader, {
    onNone: () =>
      Effect.fail(
        failed(`Asset URLs using ${url.protocol} need a ResourceLoader layer to be loaded`),
      ),
    onSome: ({ load }) => load(url),
  });
}, Traced.withSpan("urlBytes"));

export const loadBytes = Effect.fn(function* (source: ByteSource) {
  if (isBytes(source)) return source;
  if (isBlob(source))
    return new Uint8Array(
      yield* Effect.tryPromise({
        try: () => source.arrayBuffer(),
        catch: () => failed("Blob bytes could not be read"),
      }),
    );
  if (typeof source === "string" || isUrl(source)) return yield* urlBytes(source);
  return yield* source;
}, Traced.withSpan("loadBytes"));

export type ImageBatchResolver = (
  sources: ReadonlyArray<string>,
) => Effect.Effect<Readonly<Record<string, Uint8Array>>, ComposeError>;

const ResolvedImages = Schema.Record(Schema.String, Schema.Uint8Array);

export const resolveImageBatch = Effect.fn(function* (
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
          reason: `resolveImages must return Uint8Array values keyed by source: ${formatIssue(issue)}`,
        }),
    ),
  );
  return { ...resolved, ...known };
}, Traced.withSpan("resolveImageBatch"));
