import { defineBrowserCommand } from "@vitest/browser-playwright";
import { Duration, Effect } from "effect";
import type { BrowserContext, CDPSession, Page, Request } from "playwright";

declare module "vitest/browser" {
  interface BrowserCommands {
    blockLocalRuntimeNetwork: (blocked: boolean) => Promise<void>;
    trackLocalRuntimeRequests: (action: "start" | "read" | "stop") => Promise<string[]>;
  }
}

const commandDeadline = Duration.seconds(10);
const blocks = new WeakMap<Page, CDPSession>();

const answered = <A>(operation: string, send: () => Promise<A>) =>
  Effect.promise(send).pipe(
    Effect.timeoutOrElse({
      duration: commandDeadline,
      orElse: () =>
        Effect.die(`${operation} did not answer within ${Duration.format(commandDeadline)}`),
    }),
  );

const syncFrames = (page: Page) =>
  Effect.forEach(
    page.frames(),
    (frame) => answered("frame sync", () => frame.evaluate(() => undefined).catch(() => undefined)),
    { discard: true },
  );

const detach = (session: CDPSession) => answered("CDP session detach", () => session.detach());

const block = (page: Page) =>
  Effect.gen(function* () {
    if (blocks.has(page)) return;
    const session = yield* answered("CDP session", () => page.context().newCDPSession(page));
    blocks.set(page, session);
    yield* Effect.gen(function* () {
      session.on("Fetch.requestPaused", ({ requestId }) => {
        void session
          .send("Fetch.failRequest", { requestId, errorReason: "Failed" })
          .catch(() => undefined);
      });
      yield* answered("Network.enable", () => session.send("Network.enable"));
      yield* answered("Network.setCacheDisabled", () =>
        session.send("Network.setCacheDisabled", { cacheDisabled: true }),
      );
      yield* answered("Network.setBlockedURLs(block)", () =>
        session.send("Network.setBlockedURLs", { urls: ["http://*", "https://*"] }),
      );
      yield* answered("Fetch.enable", () =>
        session.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }),
      );
      yield* syncFrames(page);
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => blocks.delete(page)).pipe(Effect.andThen(Effect.exit(detach(session)))),
      ),
    );
  });

const unblock = (page: Page) =>
  Effect.gen(function* () {
    const session = blocks.get(page);
    if (session === undefined) return;
    blocks.delete(page);
    yield* Effect.gen(function* () {
      yield* answered("Network.setBlockedURLs(unblock)", () =>
        session.send("Network.setBlockedURLs", { urls: [] }).catch(() => undefined),
      );
      yield* answered("Fetch.disable", () => session.send("Fetch.disable").catch(() => undefined));
    }).pipe(Effect.ensuring(detach(session)));
    yield* syncFrames(page);
  });

export const blockLocalRuntimeNetwork = defineBrowserCommand(({ page }, blocked: boolean) =>
  Effect.runPromise(blocked ? block(page) : unblock(page)),
);

const tracked = new WeakMap<
  BrowserContext,
  { readonly urls: string[]; readonly record: (request: Request) => void }
>();

export const trackLocalRuntimeRequests = defineBrowserCommand(
  ({ page }, action: "start" | "read" | "stop") => {
    const context = page.context();
    const active = tracked.get(context);
    if (action === "start") {
      if (active !== undefined) context.off("request", active.record);
      const urls: string[] = [];
      const record = (request: Request) => {
        urls.push(request.url());
      };
      tracked.set(context, { urls, record });
      context.on("request", record);
      return [];
    }
    if (action === "stop" && active !== undefined) {
      context.off("request", active.record);
      tracked.delete(context);
    }
    return active?.urls.slice() ?? [];
  },
);
