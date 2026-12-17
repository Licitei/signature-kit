import { defineBrowserCommand } from "@vitest/browser-playwright";
import { Duration, Effect } from "effect";
import type { CDPSession, Page } from "playwright";

declare module "vitest/browser" {
  interface BrowserCommands {
    stallWasmDownload: (action: "stall" | "release", file: string) => Promise<number>;
  }
}

type Stall = { readonly session: CDPSession; readonly held: string[] };

const commandDeadline = Duration.seconds(10);
const stalls = new WeakMap<Page, Stall>();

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

const stall = (page: Page, file: string) =>
  Effect.gen(function* () {
    if (stalls.has(page)) return yield* Effect.die("A download stall is already active.");
    const session = yield* answered("CDP session", () => page.context().newCDPSession(page));
    const held: string[] = [];
    stalls.set(page, { session, held });
    session.on("Fetch.requestPaused", ({ requestId }) => held.push(requestId));
    yield* answered("Network.setCacheDisabled", () =>
      session.send("Network.setCacheDisabled", { cacheDisabled: true }),
    );
    yield* answered("Fetch.enable", () =>
      session.send("Fetch.enable", {
        patterns: [{ urlPattern: `*/${file}*`, requestStage: "Request" }],
      }),
    );
    yield* syncFrames(page);
    return 0;
  });

const release = (page: Page) =>
  Effect.gen(function* () {
    const active = stalls.get(page);
    if (active === undefined) return 0;
    stalls.delete(page);
    const { session, held } = active;
    yield* Effect.gen(function* () {
      yield* answered("Fetch.disable", () => session.send("Fetch.disable").catch(() => undefined));
      yield* Effect.forEach(
        held,
        (requestId) =>
          answered("Fetch.continueRequest", () =>
            session.send("Fetch.continueRequest", { requestId }).catch(() => undefined),
          ),
        { discard: true },
      );
    }).pipe(
      Effect.ensuring(
        answered("CDP session detach", () => session.detach().catch(() => undefined)),
      ),
    );
    yield* syncFrames(page);
    return held.length;
  });

export const stallWasmDownload = defineBrowserCommand(
  ({ page }, action: "stall" | "release", file: string) =>
    Effect.runPromise(action === "stall" ? stall(page, file) : release(page)),
);
