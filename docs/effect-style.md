# Effect style

How to write Effect 4 in SignatureKit. [CLAUDE.md](../CLAUDE.md) states the
invariants; this guide shows the shape that satisfies them. Every snippet
type-checks against `effect@4.2.1` and passes the repo's Oxlint config.

This is v4: `Either` is `Result`, there is no `Layer.scoped` (`Layer.effect`
owns the scope), and there is no `effect/unstable/*` path.

## Modules

Everything Effect ships counts, unstable modules included. `@stability unstable`
means the API may change between minors. It is not a ban.

| Capability | Import |
| --- | --- |
| Core (`Effect`, `Layer`, `Schema`, `Config`, `RcRef`, `ScopedCache`, `LayerMap`, `LayerRef`, ...) | `effect` (`Config` is `effect/Config`; there is no lowercase `effect/config`) |
| HTTP client | `effect/http` |
| DNS, addresses, networks | `effect/net` |
| RPC | `effect/rpc` |
| Workers | `effect/workers` (+ `@effect/platform-browser` for `BrowserWorker`) |
| Hashes, signatures, random | `effect/crypto` |
| Hex, Base64, `SchemaBinary` | `effect/encoding` (it also ships `Zip` and `Csv`; Rust owns ZIP by policy, and there is no CSV consumer) |
| Rate limiting, circuit breaking, key-value stores | `effect/persistence` |
| Invalidation, atoms | `effect/reactivity` |
| OTLP export | `effect/observability` |
| Test services (`TestClock`) | `effect/testing` |

`LayerMap` and `LayerRef` live in `effect` and are marked unstable.

### Modules that do not apply

| Module | Why |
| --- | --- |
| `effect/http-api`, `effect/socket` | No HTTP server or socket protocol of our own |
| `effect/jose`, `effect/protobuf`, `effect/graphql` | No JOSE, protobuf or GraphQL contract |
| `effect/sql`, `effect/cluster`, `effect/workflow`, `effect/eventlog` | Durable jobs, shards, databases and journals. A signing batch is in-memory |
| `effect/ai`, `effect/chat` | No model calls in the engine |
| `effect/cli`, `effect/process`, `effect/devtools` | Not part of a library runtime |
| `Optic`, `Channel`, `Graph`, `Trie` and other collection catalogues | No current consumer |
| `Array` helpers on byte loops | Typed arrays and indexed loops stay faster |

Exceptions: `effect/net` applies to Node network policy now.
`effect/persistence` `RateLimiter` (with `layerStoreMemory`) and
`CircuitBreaker` are in-memory candidates. `Reactivity` can drive effect
invalidation but cannot own the release of cached handles. Use
`Schema.toStandardSchemaV1` when a consumer needs a Standard Schema contract.

## No `let`

No `let` in TypeScript (WGSL source strings excepted); enforced by the no-let
check. Use `const`, folds, early returns, small pure helpers, and `MutableRef`
for service-owned synchronous state. Keep hot loops as fast as before.

## Services

A service is `Context.Service` plus a `Layer`. The layer captures its
dependencies once and returns closed methods, so the service type has
`R = never`. Methods that `yield*` are unnamed `Effect.fn`.

```ts
export class Inbox extends Context.Service<
  Inbox,
  { readonly hold: (key: string, value: Uint8Array) => Effect.Effect<boolean, StoreError> }
>()("@signature-kit/engine/Inbox") {}

export const inboxLayer = Layer.effect(
  Inbox,
  Effect.gen(function* () {
    const store = yield* Store;
    const hold = Effect.fn(function* (key: string, value: Uint8Array) {
      yield* store.put(key, value);
      return true;
    });
    return Inbox.of({ hold });
  }),
);
```

Spans go through the engine's `Traced.withSpan`, which sanitizes errors. A named
`Effect.fn("name")` opens a raw `Effect.withSpan` and bypasses that, so do not
name service methods. Use `Effect.fnUntraced` for leaf helpers on hot paths and
plain functions when nothing is yielded.

There are no Promise factories in the SDK. A consumer gets services and layers
and owns its `ManagedRuntime`.

## Errors

One `Schema.TaggedError` per failure family, branded, with its code catalog in
the package `config.ts`. Construct it at the decision point and `return yield*`
it.

```ts
export class LocalError extends Schema.TaggedError<LocalError, { readonly brand: unique symbol }>()(
  "LocalError",
  { code: LocalErrorCode },
) {}

export const hello = Effect.fn(function* (version: number) {
  if (version !== PROTOCOL_VERSION) return yield* new LocalError({ code: "protocolMismatch" });
  return { version };
});
```

Per-item outcomes use `Effect.result`. Do not write
`Effect.catch((error) => Effect.succeed(error))`: it hides the failure inside a
success.

```ts
export const outcomes = Effect.forEach(ids, (id) => Effect.result(sign(id)));
export const failed = Effect.map(outcomes, (all) => all.filter(Result.isFailure).length);
```

Narrow with `Schema.is`, never with `Object.assign` on a class instance:

```ts
const Mismatch = Schema.Struct({ code: Schema.Literal("protocolMismatch") });
export const isMismatch = (error: LocalError) => Schema.is(Mismatch)(error);
```

## Layers and the edge

Library code `yield*`s services. `Effect.provide`, `ManagedRuntime` and `run*`
belong to tests and the consumer's application. Inside `packages/*` a provide is
legal only at an assembly site on the explicit allowlist
(`allowedEffectProvideSites` in `tooling/static-checks/src/config.ts`): worker
entries, Node assembly layers and a few named layer compositions. Add a site to
that list in the same change, with review; there is no comment escape for it.
The `[allow-run]`, `[allow-provide]` and `[allow-string-secret]` directives are
honored only where `directiveScopes` permits them, which today is `apps/docs/`
alone.

```ts
export const program = Effect.gen(function* () {
  const inbox = yield* Inbox;
  return yield* inbox.hold("a", new Uint8Array(1));
});
```

The consumer assembles and runs it:

```ts
const runtime = ManagedRuntime.make(inboxLayer.pipe(Layer.provide(storeLayer)));
export const held = runtime.runPromise(Inbox.use((inbox) => inbox.hold("a", new Uint8Array(1))));
export const dispose = () => runtime.dispose();
```

Layers are memoized by object identity. Separate factory calls return distinct
layers, but a dependency object reused inside two configured graphs (a shared
fetcher or HTTP client layer) is built once and shared. Wrap each configured
subgraph that needs isolation in `Layer.fresh`:

```ts
export const strict = Layer.fresh(validationLayer([]));
export const open = Layer.fresh(validationLayer(["*"]));
```

## Telemetry

Instrument only: spans, metrics and logs. The consumer provides the
OpenTelemetry exporters (`effect/observability` `Otlp*` layers or their own).
The library never chooses an exporter or an endpoint.

## Workers

The parent is `RpcClient.layerProtocolWorker` on `BrowserWorker`. The child is
`RpcServer.layerProtocolWorkerRunner` on `BrowserWorkerRunner.layer`. Each
generation starts with a versioned `Hello` RPC; `InitialMessage` is one-way and
cannot reject a version mismatch.

```ts
export const protocol = RpcClient.layerProtocolWorker({
  minSize: 0,
  maxSize: 1,
  timeToLive: Duration.infinity,
}).pipe(Layer.provide(transport(url)));
```

`transport(url)` is built once per generation. It owns two things.

`layerProtocolWorker` retries the pool's `run` with a hard-coded
`Schedule.spaced(1000)`, so a crashed worker would be respawned silently,
outside supervision. Wrap that generation's `backing.run` with a one-shot guard
whose flag is allocated per generation; retries park, and the next generation
gets a fresh flag:

```ts
run: <A, E, R>(
  handler: (message: O) => Effect.Effect<A, E, R>,
  options?: { readonly onSpawn?: Effect.Effect<void> | undefined },
) =>
  Effect.suspend(() =>
    MutableRef.compareAndSet(started, false, true)
      ? backing.run(handler, options)
      : Effect.never,
  ),
```

`BrowserWorker.layer` closes the port but does not `terminate()` a dedicated
worker. Own the worker in the generation's scope:

```ts
Effect.acquireRelease(
  Effect.sync(() => new globalThis.Worker(url, { type: "module" })),
  (worker) => Effect.sync(() => worker.terminate()),
),
(worker) => Worker.layerSpawner(() => worker),
```

```ts
export const transport = (url: URL) =>
  Layer.mergeAll(guardedPlatform(MutableRef.make(false)), ownedWorker(url));
```

Supervision owns generations: a `ScopedCache` with capacity 1 holds the live
session, a crash invalidates only its own generation (never a newer one), and
the worker is terminated explicitly when its generation ends.

```ts
const expire = (lane: string, generation: number) =>
  ScopedCache.invalidateWhen(sessions, lane, (session) => session.generation === generation);
```

## Resources that outlive a call

- `Cache` for compiled WASM modules (shareable, safe to retry).
- `RcRef` for one live instance with an idle TTL.
- `ScopedCache` when the cached value owns a scope (a worker session).
- `RcMap` for many keyed resources.
- `Pool` only for single-shot exclusive engines; invalidate with
  `Pool.invalidate(pool, item)`.

```ts
const modules = yield* Cache.makeWith(compile, {
  capacity: 8,
  timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
});
const instance = yield* RcRef.make({ acquire: instantiate, idleTimeToLive: Duration.seconds(30) });
```

A trapped instance is poisoned. Borrow it in a child scope, retire it once, close
the child scope, and retry. `RcRef.invalidate` is unconditional, so guard it by
identity (the instance's own `retired` flag): only the first borrower of that
instance invalidates, and setting the flag plus invalidating happen in one
uninterruptible region. This is the shape of `livePdfCoreInstance`
(`packages/engine/src/wasm/pdf-bindings.ts`):

```ts
const scope = yield* Scope.fork(yield* Effect.scope);
const { core, trapped, retired } = yield* RcRef.get(ref).pipe(Scope.provide(scope));
if (!MutableRef.get(trapped)) return core;
yield* Effect.uninterruptible(
  Effect.suspend(() => {
    if (MutableRef.get(retired)) return Effect.yieldNow;
    MutableRef.set(retired, true);
    return RcRef.invalidate(ref);
  }),
);
yield* Scope.close(scope, Exit.void);
return yield* live(ref);
```

Thumbnails keep a byte-budget LRU in memory. Persisting them is a product
decision; if it is made, the path is `effect/persistence`.

## Lookups, batches and streams

`Cache.makeWith` already coalesces identical in-flight lookups; use it for
overlapping expensive reads. `Request` / `RequestResolver` only for a real N+1
that a backend can answer in one call. A bounded batch of known items is
`Effect.forEach`; paginated or unbounded output is a `Stream`; fan-out to
current listeners is `PubSub`.

The evidence fetcher is one service with four methods and an explicit timeout.
Any cache in front of it keys on everything that changes the answer: operation,
URL, request bytes (OCSP and timestamp), network policy and timeout.

```ts
export class EvidenceFetcher extends Context.Service<
  EvidenceFetcher,
  {
    readonly ocsp: (url: string, request: Uint8Array, timeoutMillis?: number) => Effect.Effect<Uint8Array, EvidenceFetchError>;
    readonly crl: (url: string, timeoutMillis?: number) => Effect.Effect<Uint8Array, EvidenceFetchError>;
    readonly certificate: (url: string, timeoutMillis?: number) => Effect.Effect<Uint8Array, EvidenceFetchError>;
    readonly timestamp: (url: string, request: Uint8Array, timeoutMillis?: number) => Effect.Effect<Uint8Array, EvidenceFetchError>;
  }
>()("@signature-kit/engine/EvidenceFetcher") {}
```

Retry is classified: name the transient codes and statuses (408, 429, 502, 503,
504), and convert milliseconds to `Duration` before scheduling. Prefer this over
`HttpClient.retryTransient`, which also retries 500 and ORs a custom `while`
predicate with its own rather than narrowing it.

```ts
const transientStatuses = new Set([408, 429, 502, 503, 504]);
```

```ts
export const retried = exchange.pipe(
  Effect.retry({
    times: 2,
    schedule: Schedule.exponential(Duration.millis(100)),
    while: ({ code, status }) =>
      code === "transport" || (code === "status" && status !== undefined && transientStatuses.has(status)),
  }),
);
```

## HTTP

`HttpClient.filterStatusOk` transforms a client. For one response use
`HttpClientResponse.filterStatusOk`. Request, status check and body read form
one lifecycle: use `HttpClient.withScope` so the request is attached to the
scope, close that scope with `Effect.scoped`, and put the `Duration` timeout
around the whole scoped exchange. A timeout interrupts it, closing the scope
aborts the request.

```ts
const timeout = Effect.timeoutOrElse({
  duration: Duration.seconds(10),
  orElse: () => Effect.fail(new FetchError({ code: "timeout" })),
});
```

```ts
const client = HttpClient.withScope(yield* HttpClient.HttpClient);
return yield* client.get(url).pipe(
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.flatMap((response) => response.arrayBuffer),
  Effect.scoped,
  timeout,
);
```

`WebAssembly.compileStreaming` goes through `effect/http` too:
`HttpClientResponse.toWeb` returns `Option<Response>` for fetch-backed
responses. After `toWeb` the body belongs to the returned `Response`; only
closing the `withScope` scope cancels the request, so compile inside it:

```ts
const client = HttpClient.withScope(yield* HttpClient.HttpClient);
return yield* client.get(url).pipe(
  Effect.flatMap(HttpClientResponse.filterStatusOk),
  Effect.flatMap((response) => Effect.fromOption(HttpClientResponse.toWeb(response))),
  Effect.mapError(() => new FetchError({ code: "transport" })),
  Effect.flatMap((web) =>
    Effect.tryPromise({
      try: () => WebAssembly.compileStreaming(web),
      catch: () => new FetchError({ code: "compile" }),
    }),
  ),
  Effect.scoped,
  timeout,
);
```

Raw `fetch` only where a measured bundle budget forbids `effect/http`; then
inject `FetchHttpClient.Fetch` rather than reading the global.

## Time, randomness, bytes

`Effect.sleep` and `Schedule` over `setTimeout`. `Clock` over `Date.now`.
`SecureRandom` over `crypto.getRandomValues` and `crypto.randomUUID`.
`effect/encoding` over hand-rolled hex and base64.

```ts
const now = yield* Clock.currentTimeMillis;
const random = yield* SecureRandom.SecureRandom;
const nonce = yield* random.randomBytes(16);
return { now, nonce: Hex.encode(nonce) };
```

## State and concurrency

- `Ref` for cross-fiber state owned by a layer.
- `SubscriptionRef` for a store the UI subscribes to.
- `MutableRef` for a synchronous flag (a WASM trap bit, a run guard).
- `FiberHandle` when a newer call cancels the previous one (paint, search);
  `FiberSet` when several run until the scope closes. Do not store fibers in a
  `Map`.
- A plain `Map` that lives inside one call, or a per-instance asset `Map` used
  across many calls under one owner permit, stays a `Map`.
- `Semaphore` for byte budgets; `TxPriorityQueue` for the raster priority gate
  (extract a shared gate only when a second caller exists).

```ts
const state = yield* SubscriptionRef.make<ViewerState>({ page: 1 });
return SubscriptionRef.changes(state);
```

```ts
const handle = yield* FiberHandle.make<void, never>();
return (page: number) => FiberHandle.run(handle, paint(page));
```

```ts
const bytes = yield* Semaphore.make(64 * 1024 * 1024);
return (size: number) => render(size).pipe(Semaphore.withPermits(bytes, size));
```

## Pitfalls

- **`Semaphore` is not FIFO.** A large waiter can starve behind small ones. Use
  `TxPriorityQueue` when order matters.
- **`Stream.fromEventListener` breaks synchronous `preventDefault`.** The event
  is consumed on a later fiber step, after the browser has acted. Register the
  listener with `Effect.acquireRelease` and decide synchronously:

  ```ts
  export const listen = Effect.acquireRelease(
    Effect.sync(() => target.addEventListener("drop", onDrop)),
    () => Effect.sync(() => target.removeEventListener("drop", onDrop)),
  );
  ```

- **`PubSub.shutdown` drops buffered events.** Use `PubSub.end` to deliver what
  is buffered plus a final message:

  ```ts
  export const finish = (events: PubSub.PubSub<Event>) => PubSub.end(events, done);
  ```

- **`Schema.Result` is positional:** `Schema.Result(success, failure)`, not an
  options object.
- **`SchemaBinary.uint32` is for binary layouts.** It is a number schema with a
  uint32 check plus a fixed-width binary annotation. For plain numbers use
  `Schema.Int.check(Schema.isUint32())`.
- **Nested `@effect/vitest` `layer(...)` blocks share one runtime, so its
  `TestClock` is shared by every case in the block.** A top-level `layer(...)`
  builds per test by default (`buildPerTest: true`) and gives each case a fresh
  clock. Either way, build mutable resources inside each case.
- **`Effect.void` is not `Effect.undefined`.** When an optional-value contract
  needs `undefined`, use `Effect.undefined` (or keep
  `Effect.succeed(undefined)`).

## Tests

`@effect/vitest`, real layers, `TestClock`, scoped local HTTP servers. No module
mocks or spies. `expect(value)` returns an assertion object and
`.toBe(...)` returns `void`: call it, do not `yield*` it.

```ts
layer(inboxLayer.pipe(Layer.provide(storeLayer)))("inbox", (it) => {
  it.effect("holds a value", () =>
    Effect.gen(function* () {
      const inbox = yield* Inbox;
      expect(yield* inbox.hold("a", new Uint8Array(1))).toBe(true);
    }),
  );
});
```

```ts
const fiber = yield* Effect.forkChild(Effect.sleep("1 minute"));
yield* TestClock.adjust("1 minute");
yield* Fiber.join(fiber);
```

## Lint

Oxlint with `@effect/tsgo`, type-aware, is the gate.

- `@effect/tsgo`, `oxlint` and `oxlint-tsgolint` pins follow the
  `@effect/tsgo@0.74.2` compatibility matrix; `prepare` patches Oxlint only.
- The correctness preset stays on; `effect-native` rules are selected by hand in
  `tooling/oxc/base.json`. Blanket style and maintainer presets stay
  discretionary.
- `unstable-api-usage` stays off: `effect/rpc`, `effect/workers`, `effect/http`
  and `effect/observability` are used on purpose.
- `lazy-effect` stays off until measured.
- `effect-succeed-with-void` stays off (see `Effect.undefined` above).
- Do not disable editor diagnostics unless you have reproduced duplicate
  reports.

## Resources

Ranked; the compiled version decides.

1. **Published `effect@4.2.1` declarations and source** in `node_modules/effect`
   (JSDoc, `@stability` tags). For worker RPC read `rpc/RpcClient.ts`
   (`layerProtocolWorker`), `workers/Worker.ts`, and
   `@effect/platform-browser` `BrowserWorker.ts` in the
   [Effect repository](https://github.com/Effect-TS/effect).
2. [effect.website API reference](https://effect.website/) (Layer, RcRef,
   ScopedCache, RequestResolver, ManagedRuntime, Effect). Good for discovery;
   some pages track `main`, so verify against 4.2.1.
3. `migration/v3-to-v4.md` in the Effect repository: renames and removed APIs.
   Use it to reject v3 snippets.
4. [`@effect/tsgo`](https://www.npmjs.com/package/@effect/tsgo) 0.74.2 rule docs and
   Oxlint presets: which patterns the linter rejects.
5. This repo's fixtures and tests (Oxlint integration tests, runtime contract,
   local HTTP servers): the executable proof of the house style.
6. Effect's agent guide, `.agents/AGENTS.md` at the Effect monorepo root:
   workflow for changing Effect, not idioms.
7. [t3code](https://github.com/pingdotgg/t3code) `HookInbox.ts`: a small
   service shape. Example only.
8. [Alchemy](https://github.com/alchemy-run/alchemy) `RpcWorker.ts`: Cloudflare
   specific; it does not decide browser worker ownership. Read, do not copy.
9. `effect/ui` and Foldkit snippets: `apps/docs` only, not the engine.
10. Blogs and posts: not version-pinned; never a source of truth for 4.2.1.
