import * as BrowserWorker from "@effect/platform-browser/BrowserWorker";
import {
  Context,
  Deferred,
  Exit,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  Ref,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import * as RpcClient from "effect/rpc/RpcClient";
import type { RpcClientError } from "effect/rpc/RpcClientError";
import { A1Sessions } from "@signature-kit/engine/engine";
import { makeSignatureBadge } from "@signature-kit/engine/pdf-signatures";
import { ComposeRuntime } from "@signature-kit/engine/wasm/compose";
import { LocalError } from "@signature-kit/engine/rpc-signing";
import type { A1SessionBinding } from "@signature-kit/engine/rpc-signing";
import {
  SignaturePool,
  computePlacement,
  displayedSize,
  helperByteBudget,
  noteHelperHandoff,
  makeLocalCompute,
  resolveWidget,
} from "@signature-kit/engine/signature-compute";
import type { PrepareComputeInput } from "@signature-kit/engine/signature-compute";
import { SigningHelperRpcs } from "@signature-kit/engine/signing-helper";
import { Codecs } from "@signature-kit/engine/wasm/codecs";
import { SigningModuleLoader, SigningPdfCore } from "@signature-kit/engine/wasm/pdf-signing-core";

export const SigningPoolSizeSchema = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 64 }),
);

const HELPER_START_TIMEOUT = Duration.seconds(10);

class HelperClient extends Context.Service<
  HelperClient,
  RpcClient.FromGroup<typeof SigningHelperRpcs, RpcClientError>
>()("@signature-kit/browser/SigningHelperClient") {}

type Helper = {
  readonly client: Context.Service.Shape<typeof HelperClient>;
  readonly adopted: Ref.Ref<string | undefined>;
  readonly adoptLock: Semaphore.Semaphore;
  readonly terminate: Effect.Effect<void>;
};

type Scheduler = {
  readonly helpers: ReadonlyArray<Helper>;
  readonly inFlight: ReadonlyMap<Helper, number>;
  readonly lost: ReadonlySet<Helper>;
};

const helperLayer = (worker: Worker, signing: WebAssembly.Module, codecs: WebAssembly.Module) =>
  Layer.effect(HelperClient, RpcClient.make(SigningHelperRpcs, { disableTracing: true })).pipe(
    Layer.provide(
      RpcClient.layerProtocolWorker({ size: 1, concurrency: 64 }).pipe(
        Layer.provide(
          BrowserWorker.layer(() => {
            worker.postMessage({ signing, codecs });
            return worker;
          }),
        ),
      ),
    ),
  );

export const signingPoolLayer = (
  size: number,
  createWorker: () => Worker,
  byteBudget = helperByteBudget,
  requestTimeout: Duration.Input = Duration.seconds(30),
) =>
  Layer.effect(
    SignaturePool,
    Effect.gen(function* () {
      const count = yield* Schema.decodeUnknownEffect(SigningPoolSizeSchema)(size).pipe(
        Effect.orDie,
      );
      const a1 = yield* A1Sessions;
      const loadModule = yield* SigningModuleLoader;
      const core = yield* SigningPdfCore;
      const codecs = yield* Codecs;
      const composeRuntime = Option.getOrUndefined(yield* Effect.serviceOption(ComposeRuntime));
      const renderBadge = yield* makeSignatureBadge(composeRuntime);
      const local = makeLocalCompute(a1, renderBadge);
      const scope = yield* Effect.scope;
      const scheduler = yield* Ref.make<Scheduler>({
        helpers: [],
        inFlight: new Map(),
        lost: new Set(),
      });
      const lose = (helper: Helper) =>
        Ref.update(scheduler, (current) => ({
          ...current,
          lost: new Set(current.lost).add(helper),
        })).pipe(Effect.andThen(helper.terminate));
      const startOne = (module: WebAssembly.Module, codecsModule: WebAssembly.Module) =>
        Effect.gen(function* () {
          const helperScope = yield* Scope.fork(scope);
          return yield* Effect.gen(function* () {
            const worker = yield* Effect.try({
              try: createWorker,
              catch: () =>
                new LocalError({ code: "workerUnavailable", workerReason: "workerCreation" }),
            });
            const terminate = Effect.sync(() => worker.terminate());
            yield* Effect.addFinalizer(() => terminate);
            const failed = yield* Deferred.make<void>();
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                const onError = (event: ErrorEvent) => {
                  event.preventDefault();
                  Deferred.doneUnsafe(failed, Exit.void);
                };
                worker.addEventListener("error", onError);
                return onError;
              }),
              (onError) => Effect.sync(() => worker.removeEventListener("error", onError)),
            );
            const client = yield* Effect.raceFirst(
              Effect.gen(function* () {
                const context = yield* Layer.build(helperLayer(worker, module, codecsModule));
                const helperClient = Context.get(context, HelperClient);
                yield* helperClient.HelperReady(undefined);
                return helperClient;
              }),
              Deferred.await(failed).pipe(Effect.as(undefined)),
            );
            if (client === undefined) return undefined;
            const helper: Helper = {
              client,
              adopted: yield* Ref.make<string | undefined>(undefined),
              adoptLock: yield* Semaphore.make(1),
              terminate,
            };
            yield* Deferred.await(failed).pipe(Effect.andThen(lose(helper)), Effect.forkScoped);
            return helper;
          }).pipe(
            Scope.provide(helperScope),
            Effect.timeoutOption(HELPER_START_TIMEOUT),
            Effect.map(Option.filter((helper): helper is Helper => helper !== undefined)),
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) && Option.isSome(exit.value)
                ? Effect.void
                : Scope.close(helperScope, exit),
            ),
          );
        }).pipe(
          Effect.catchTag("LocalError", () => Effect.succeed(Option.none<Helper>())),
          Effect.catchTag("RpcClientError", () => Effect.succeed(Option.none<Helper>())),
          Effect.catchTag("WorkerError", () => Effect.succeed(Option.none<Helper>())),
        );
      const start = Effect.gen(function* () {
        const [module, codecsModule] = yield* Effect.all([loadModule, codecs.module], {
          concurrency: 2,
        }).pipe(
          Effect.mapError(({ code }) => new LocalError({ code: "pdfReadFailed", pdfCode: code })),
        );
        yield* Effect.forEach(
          Array.from({ length: count }),
          () =>
            startOne(module, codecsModule).pipe(
              Effect.flatMap((helper) =>
                Option.isSome(helper)
                  ? Ref.update(scheduler, (current) => ({
                      ...current,
                      helpers: [...current.helpers, helper.value],
                    }))
                  : Effect.void,
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
        return (yield* Ref.get(scheduler)).helpers;
      }).pipe(Effect.forkIn(scope));
      const startOnce = yield* Effect.cached(start);
      const started = startOnce.pipe(Effect.flatMap(Fiber.join));
      const affinity = yield* Ref.make(new Map<string, Helper>());
      const held = yield* Ref.make(new Map<string, number>());
      const retained = yield* Ref.make(0);
      const noteHeld = (key: string, bytes: number) =>
        Effect.gen(function* () {
          const previous = (yield* Ref.get(held)).get(key) ?? 0;
          yield* Ref.update(held, (current) => new Map(current).set(key, bytes));
          yield* Ref.update(retained, (used) => used + bytes - previous);
        });
      const dropHeld = (key: string) =>
        Effect.gen(function* () {
          const previous = (yield* Ref.get(held)).get(key) ?? 0;
          if (previous === 0) return;
          yield* Ref.update(held, (current) => {
            const next = new Map(current);
            next.delete(key);
            return next;
          });
          yield* Ref.update(retained, (used) => used - previous);
        });

      const acquire = (preferred?: Helper) =>
        Ref.modify(scheduler, (current) => {
          let selected =
            preferred !== undefined &&
            current.helpers.includes(preferred) &&
            !current.lost.has(preferred)
              ? preferred
              : undefined;
          let lowest = selected === undefined ? Infinity : (current.inFlight.get(selected) ?? 0);
          if (selected === undefined) {
            for (const helper of current.helpers) {
              if (current.lost.has(helper)) continue;
              const load = current.inFlight.get(helper) ?? 0;
              if (load < lowest) {
                lowest = load;
                selected = helper;
              }
            }
          }
          if (selected === undefined) return [undefined, current];
          const inFlight = new Map(current.inFlight);
          inFlight.set(selected, lowest + 1);
          return [selected, { ...current, inFlight }];
        });
      const releaseHelper = (helper: Helper) =>
        Ref.update(scheduler, (current) => {
          const load = (current.inFlight.get(helper) ?? 1) - 1;
          const inFlight = new Map(current.inFlight);
          if (load > 0) inFlight.set(helper, load);
          else inFlight.delete(helper);
          return { ...current, inFlight };
        });
      const withHelper = <A, E>(
        preferred: Helper | undefined,
        use: (helper: Helper | undefined) => Effect.Effect<A, E>,
      ) =>
        Effect.acquireUseRelease(acquire(preferred), use, (helper) =>
          helper === undefined ? Effect.void : releaseHelper(helper),
        );
      const forget = (key: string) =>
        Ref.update(affinity, (current) => {
          const next = new Map(current);
          next.delete(key);
          return next;
        });
      const isLost = (helper: Helper) =>
        Ref.get(scheduler).pipe(Effect.map(({ lost }) => lost.has(helper)));
      const answered = <A, E>(
        helper: Helper,
        request: Effect.Effect<A, E | RpcClientError>,
        fallback: Effect.Effect<A, E>,
      ) =>
        request.pipe(
          Effect.interruptible,
          Effect.timeoutOption(requestTimeout),
          Effect.catchTag("RpcClientError", () => Effect.succeed(Option.none<A>())),
          Effect.flatMap((answer) =>
            Option.isSome(answer)
              ? Effect.succeed(answer.value)
              : lose(helper).pipe(Effect.andThen(fallback)),
          ),
        );
      const adopt = Effect.fnUntraced(function* (helper: Helper, session: A1SessionBinding) {
        yield* helper.adoptLock.withPermit(
          Effect.gen(function* () {
            const current = `${session.sessionId}/${session.generation}`;
            if ((yield* Ref.get(helper.adopted)) === current) return;
            yield* helper.client.HelperAdopt(yield* a1.share(session));
            yield* Ref.set(helper.adopted, current);
          }),
        );
      });

      const prepareBadgeInput = Effect.fnUntraced(function* (
        bytes: Uint8Array,
        input: PrepareComputeInput,
      ) {
        if (input.options.appearance.kind !== "badge" || input.badgePdf !== undefined) return input;
        if (input.profile === undefined || input.signedAt === undefined) {
          return yield* new LocalError({ code: "pdfPrepareFailed" });
        }
        const backend = yield* core.pipe(
          Effect.mapError(({ code }) => new LocalError({ code: "pdfReadFailed", pdfCode: code })),
        );
        const report = yield* backend
          .signatureFields(bytes)
          .pipe(
            Effect.mapError(({ code }) => new LocalError({ code: "pdfReadFailed", pdfCode: code })),
          );
        const widget = yield* resolveWidget(report, input.options);
        const size = displayedSize(report, widget);
        if (size === undefined) return input;
        const badgePdf = yield* renderBadge(
          input.options.session,
          size,
          input.options.appearance,
          input.profile,
          input.signedAt,
        );
        const { profile: _profile, signedAt: _signedAt, ...rest } = input;
        return { ...rest, badgePdf };
      });

      return SignaturePool.of({
        size: count,
        available: started.pipe(Effect.map((all) => all.length)),
        prewarm: started.pipe(
          Effect.flatMap((all) =>
            Effect.forEach(
              all,
              (helper) => answered(helper, helper.client.HelperPrewarm(undefined), Effect.void),
              { concurrency: "unbounded", discard: true },
            ),
          ),
        ),
        prepare: Effect.fnUntraced(function* (source, input) {
          if (computePlacement(source.revision.byteLength) === "local") {
            return yield* local.prepare(source, input);
          }
          if ((yield* Ref.get(retained)) + source.revision.byteLength > byteBudget) {
            return yield* local.prepare(source, input);
          }
          yield* started;
          return yield* withHelper(undefined, (helper) => {
            if (helper === undefined) return local.prepare(source, input);
            return Effect.gen(function* () {
              const bytes = yield* source.revision.read;
              const preparedInput = yield* prepareBadgeInput(bytes, input);
              return yield* answered(
                helper,
                Effect.gen(function* () {
                  yield* noteHelperHandoff(bytes.byteLength);
                  yield* Ref.update(affinity, (current) =>
                    new Map(current).set(source.key, helper),
                  );
                  const [, prepared] = yield* Effect.all(
                    [
                      adopt(helper, preparedInput.options.session),
                      helper.client.HelperPrepare({
                        key: source.key,
                        bytes,
                        input: preparedInput,
                      }),
                    ],
                    { concurrency: 2 },
                  );
                  yield* noteHeld(source.key, source.revision.byteLength);
                  return prepared;
                }),
                forget(source.key).pipe(
                  Effect.andThen(dropHeld(source.key)),
                  Effect.andThen(local.prepare(source, preparedInput)),
                ),
              );
            });
          });
        }),
        sign: Effect.fnUntraced(function* (source, input) {
          if (computePlacement(source.revision.byteLength) === "local") {
            return yield* local.sign(source, input);
          }
          const known = (yield* Ref.get(affinity)).get(source.key);
          return yield* withHelper(known, (helper) => {
            if (helper === undefined) return local.sign(source, input);
            return answered(
              helper,
              Effect.gen(function* () {
                yield* adopt(helper, input.session);
                const bytes =
                  helper === known
                    ? undefined
                    : yield* source.revision.read.pipe(
                        Effect.tap((read) => noteHelperHandoff(read.byteLength)),
                      );
                return yield* helper.client.HelperSign({
                  key: source.key,
                  bytes,
                  input:
                    helper === known
                      ? {
                          session: input.session,
                          policy: input.policy,
                          signedAt: input.signedAt,
                          digest: input.digest,
                        }
                      : input,
                });
              }),
              local.sign(source, input),
            ).pipe(Effect.tap(() => forget(source.key).pipe(Effect.andThen(dropHeld(source.key)))));
          });
        }),
        release: (key) =>
          Effect.gen(function* () {
            const helper = (yield* Ref.get(affinity)).get(key);
            yield* forget(key);
            yield* dropHeld(key);
            if (helper === undefined || (yield* isLost(helper))) return;
            yield* answered(helper, helper.client.HelperRelease({ key }), Effect.void);
          }),
      });
    }),
  );
