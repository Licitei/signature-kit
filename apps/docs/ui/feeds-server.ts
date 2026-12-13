import { Effect } from "effect";
import { feedResponse } from "./feeds";
import { siteOrigin } from "./site-origin";

export { feedResponse } from "./feeds";

export const feedPaths: ReadonlyArray<string> = ["/sitemap.xml", "/blog/rss.xml"];

export interface FeedArtifact {
  readonly path: string;
  readonly contentType: string;
  readonly body: string;
}

const artifact = (path: string): Effect.Effect<FeedArtifact | undefined> =>
  Effect.gen(function* () {
    const response = yield* feedResponse(new Request(`${siteOrigin}${path}`));
    if (response === undefined) return undefined;
    const body = yield* Effect.promise(() => response.text());
    return {
      path,
      contentType: response.headers.get("content-type") ?? "application/xml",
      body,
    };
  });

export const feedArtifacts = (): Effect.Effect<ReadonlyArray<FeedArtifact>> =>
  Effect.forEach(feedPaths, artifact).pipe(
    Effect.map((entries) => entries.flatMap((entry) => (entry === undefined ? [] : [entry]))),
  );
