import { Effect, Result, Schema } from "effect";
import { resolveContent } from "./content";
import {
  earlyResponse,
  readRequestText,
  requestBodyErrorResponse,
  requestMediaType,
} from "./request-body";
import {
  AnalyticsDeliveryError,
  defaultServerAnalyticsLayer,
  ServerAnalytics,
} from "../lib/posthog/server";

const BoundedText = Schema.String.check(Schema.isMaxLength(2000));
const Route = Schema.String.check(Schema.isMaxLength(200));
const PageFeedback = Schema.Struct({
  route: Route,
  opinion: Schema.Literals(["good", "bad"]),
  message: BoundedText,
});
const TextFeedback = Schema.Struct({
  route: Route,
  blockId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  blockBody: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  message: BoundedText,
});

const feedbackPaths: ReadonlyArray<string> = ["/api/feedback/page", "/api/feedback/text"];
export const isFeedbackPath = (path: string) =>
  feedbackPaths.some((feedbackPath) => feedbackPath === path);

const maxFeedbackBytes = 8192;

const feedbackResponseWithAnalytics = (
  request: Request,
): Effect.Effect<Response | undefined, never, ServerAnalytics> =>
  Effect.gen(function* () {
    const path = new URL(request.url).pathname;
    if (!isFeedbackPath(path)) return undefined;
    if (request.method !== "POST")
      return yield* earlyResponse(
        request,
        new Response(null, { status: 405, headers: { allow: "POST" } }),
      );
    if (requestMediaType(request) !== "application/json")
      return yield* earlyResponse(request, new Response(null, { status: 415 }));
    const length = Number(request.headers.get("content-length") ?? "0");
    if (!Number.isFinite(length) || length > maxFeedbackBytes)
      return yield* earlyResponse(request, new Response(null, { status: 413 }));
    const decoded = yield* readRequestText(request, maxFeedbackBytes).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(path.endsWith("/page") ? PageFeedback : TextFeedback),
          { onExcessProperty: "error" },
        ),
      ),
      Effect.result,
    );
    if (Result.isFailure(decoded)) return requestBodyErrorResponse(decoded.failure);
    const data = decoded.success;
    const match = /^\/docs(?:\/(.*))?$/.exec(data.route);
    if (match === null || resolveContent("docs", match[1] ?? "") === undefined)
      return new Response(null, { status: 400 });
    const analytics = yield* ServerAnalytics;
    const result = yield* analytics
      .capture(
        "opinion" in data ? "page_feedback_submitted" : "text_feedback_submitted",
        "docs-server:internal",
        "opinion" in data
          ? { route: data.route, opinion: data.opinion, message: data.message }
          : {
              route: data.route,
              block_id: data.blockId,
              block_body: data.blockBody,
              message: data.message,
            },
      )
      .pipe(Effect.result);
    if (Result.isFailure(result)) return new Response(null, { status: 503 });
    return Response.json({});
  });

export const feedbackResponse = (
  request: Request,
  analytics?: typeof ServerAnalytics.Service | null,
): Effect.Effect<Response | undefined> => {
  if (analytics != null)
    return feedbackResponseWithAnalytics(request).pipe(
      // [allow-provide: caller-supplied analytics service at the route boundary]
      Effect.provideService(ServerAnalytics, analytics),
    );
  if (analytics !== null && defaultServerAnalyticsLayer !== undefined) {
    const path = new URL(request.url).pathname;
    if (!isFeedbackPath(path)) return Effect.succeed(undefined);
    return feedbackResponseWithAnalytics(request).pipe(
      // [allow-provide: default analytics layer at the route boundary]
      Effect.provide(defaultServerAnalyticsLayer),
      Effect.orDie,
    );
  }
  return feedbackResponseWithAnalytics(request).pipe(
    // [allow-provide: unconfigured analytics service at the route boundary]
    Effect.provideService(
      ServerAnalytics,
      ServerAnalytics.of({
        capture: () =>
          Effect.fail(
            new AnalyticsDeliveryError({
              code: "unconfigured",
              reason: "PostHog is not configured",
            }),
          ),
      }),
    ),
  );
};
