import { Effect, Schema } from "effect";
import type { Duration } from "effect";

export const SiteFetchErrorCode = Schema.Literals(["network", "status", "timeout"]);
export type SiteFetchErrorCode = typeof SiteFetchErrorCode.Type;

export class SiteFetchError extends Schema.TaggedError<
  SiteFetchError,
  { readonly brand: unique symbol }
>()("SiteFetchError", { code: SiteFetchErrorCode, status: Schema.optional(Schema.Int) }) {}

export const fetchBody = <A>(
  url: string,
  init: RequestInit,
  deadline: Duration.Input,
  read: (response: Response) => Promise<A>,
): Effect.Effect<A, SiteFetchError> =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(url, { ...init, signal });
      if (response.ok) return { ok: true as const, value: await read(response) };
      await response.body?.cancel();
      return { ok: false as const, status: response.status };
    },
    catch: () => new SiteFetchError({ code: "network" }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: deadline,
      orElse: () => Effect.fail(new SiteFetchError({ code: "timeout" })),
    }),
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed(result.value)
        : Effect.fail(new SiteFetchError({ code: "status", status: result.status })),
    ),
  );
