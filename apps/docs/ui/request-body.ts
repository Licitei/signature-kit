import { ByteSize, Duration, Effect, Match, Schema, Stream } from "effect";

export const RequestBodyErrorCode = Schema.Literals(["tooLarge", "unreadable", "timeout"]);
export type RequestBodyErrorCode = typeof RequestBodyErrorCode.Type;

export class RequestBodyError extends Schema.TaggedError<
  RequestBodyError,
  { readonly brand: unique symbol }
>()("RequestBodyError", { code: RequestBodyErrorCode }) {}

export const requestBodyDeadline = Duration.seconds(10);

export const requestMediaType = (request: Request): string =>
  request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

export const discardRequestBody = (request: Request): Effect.Effect<void> => {
  const body = request.body;
  if (body === null || body.locked) return Effect.void;
  return Effect.tryPromise({
    try: () => body.cancel(),
    catch: () => new RequestBodyError({ code: "unreadable" }),
  }).pipe(Effect.ignore);
};

export const earlyResponse = (request: Request, response: Response): Effect.Effect<Response> =>
  Effect.as(discardRequestBody(request), response);

export const readRequestText = (
  request: Request,
  maxBytes: number,
): Effect.Effect<string, RequestBodyError> => {
  const body = request.body;
  if (body === null) return Effect.succeed("");
  return Stream.fromReadableStream({
    evaluate: () => body,
    onError: () => new RequestBodyError({ code: "unreadable" }),
  }).pipe(
    Stream.limitBytes(ByteSize.bytes(maxBytes), () =>
      Stream.fail(new RequestBodyError({ code: "tooLarge" })),
    ),
    Stream.decodeText,
    Stream.mkString,
    Effect.timeoutOrElse({
      duration: requestBodyDeadline,
      orElse: () => Effect.fail(new RequestBodyError({ code: "timeout" })),
    }),
  );
};

export const requestBodyErrorResponse = (error: RequestBodyError | Schema.SchemaError): Response =>
  new Response(null, {
    status: Match.value(error).pipe(
      Match.tag("SchemaError", () => 400),
      Match.tag("RequestBodyError", ({ code }) =>
        Match.value(code).pipe(
          Match.when("tooLarge", () => 413),
          Match.when("unreadable", () => 400),
          Match.when("timeout", () => 408),
          Match.exhaustive,
        ),
      ),
      Match.exhaustive,
    ),
  });
