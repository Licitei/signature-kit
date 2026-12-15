// @effect-diagnostics experimentalApiUsage:off
import { expect, it } from "@effect/vitest";
import { Context, Effect, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { Component, Query, Renderer } from "effect/ui";
import { component, renderDocument } from "../../dist/pdf-ui.js";

class Letterhead extends Context.Service<Letterhead, { readonly name: string }>()(
  "test/Letterhead",
) {}

class Signer extends Query.Service<Signer>()("test/Signer", {
  args: { id: Schema.String },
  success: Schema.Struct({ name: Schema.String }),
  error: Schema.Never,
  staleTime: "30 seconds",
}) {}

const signers = (names: Readonly<Record<string, string>>) =>
  Signer.toLayer(({ id }) => {
    const name = names[id];
    return name === undefined ? Effect.never : Effect.succeed({ name });
  });

class Lookup extends Query.Service<Lookup>()("test/Lookup", {
  args: { id: Schema.String },
  success: Schema.Struct({ name: Schema.String }),
  error: Schema.String,
  staleTime: "30 seconds",
}) {}

const lookups = Lookup.toLayer(({ id }) =>
  id === "1" ? Effect.succeed({ name: "Maria Souza" }) : Effect.fail("no data"),
);

const cpf = "123.456.789-09";

const Empty = Schema.Struct({});
const Line = component({ name: "Line", props: Empty, model: Empty, message: Schema.Never }).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.text().children("Assinado digitalmente"),
});
const Secret = component({
  name: "Secret",
  props: Empty,
  model: Schema.Struct({ token: Schema.optional(Schema.Redacted(Schema.String)) }),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.text().children("Selo"),
});
const SecretSigner = component({
  name: "SecretSigner",
  props: Empty,
  model: Schema.Struct({ token: Schema.optional(Schema.Redacted(Schema.String)) }),
  message: Schema.Never,
  queries: { signer: { query: Signer, args: () => ({ id: "pending" }) } },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h
      .page()
      .children(
        h.text().children(h.queries.signer._tag === "Success" ? h.queries.signer.value.name : "…"),
      ),
});

const page = (child: Component.Mountable<{}, never>) =>
  component({
    name: "Contract",
    props: Empty,
    model: Empty,
    message: Schema.Never,
    children: () => ({ line: Component.child(child) }),
  }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) => h.page().children(h.text().children("Contrato"), h.children.line()),
  });

const SignerList = (ids: ReadonlyArray<string>) =>
  component({
    name: "Signers",
    props: Empty,
    model: Empty,
    message: Schema.Never,
    queries: {
      signers: { queryMany: Signer, args: () => ids.map((id) => ({ id })) },
      lead: { query: Signer, args: () => undefined },
    },
  }).make({
    init: () => ({}),
    update: ($) => $.model,
    view: (h) =>
      h
        .page()
        .children(
          h
            .text()
            .children(
              `Signers: ${h.queries.signers
                .map(({ result }) => (result._tag === "Success" ? result.value.name : "…"))
                .join(", ")}`,
            ),
        ),
  });

const SingleLookup = component({
  name: "Lookup",
  props: Empty,
  model: Empty,
  message: Schema.Never,
  queries: { signer: { query: Lookup, args: () => ({ id: cpf }) } },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h
      .page()
      .children(
        h
          .text()
          .children(h.queries.signer._tag === "Success" ? h.queries.signer.value.name : "LOADING"),
      ),
});

const LookupList = component({
  name: "LookupList",
  props: Empty,
  model: Empty,
  message: Schema.Never,
  queries: { signers: { queryMany: Lookup, args: () => [{ id: "1" }, { id: "2" }] } },
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    h
      .page()
      .children(
        h
          .text()
          .children(
            `List: ${h.queries.signers
              .map(({ result }) => (result._tag === "Success" ? result.value.name : "LOADING"))
              .join(", ")}`,
          ),
      ),
});

const Signatories = component({
  name: "Signatories",
  props: Empty,
  model: Empty,
  message: Schema.Never,
  children: () => ({ signers: Component.childMany(Secret, { keys: [cpf] }) }),
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) => h.page().children(h.children.signers(cpf)),
});

const afterBudget = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.flip(effect));
    yield* TestClock.adjust("2 seconds");
    return yield* Fiber.join(fiber);
  });

it.effect("prints synchronous providers, settled queries and disabled or empty queries", () =>
  Effect.gen(function* () {
    const ready = Component.provide(Line, Layer.succeed(Letterhead, { name: "Licitei" }));
    expect((yield* renderDocument(page(ready), {})).pages).toHaveLength(1);
    const settled = yield* renderDocument(SignerList(["1", "2"]), {}).pipe(
      Effect.provide(signers({ "1": "Maria Souza", "2": "João Lima" })),
    );
    expect(JSON.stringify(settled)).toContain("Signers: Maria Souza, João Lima");
    const empty = yield* renderDocument(SignerList([]), {}).pipe(Effect.provide(signers({})));
    expect(JSON.stringify(empty)).toContain("Signers: ");
  }),
);

it.effect("rejects a provider kept off the server and state it cannot inspect", () =>
  Effect.gen(function* () {
    const client = Component.provide(Line, Layer.succeed(Letterhead, { name: "Licitei" }), {
      server: false,
    });
    expect(yield* Effect.flip(renderDocument(page(client), {}))).toMatchObject({
      code: "invalidDocument",
      reason: expect.stringContaining("/Contract/Line"),
    });
    expect(yield* Effect.flip(renderDocument(page(Secret), {}))).toMatchObject({
      code: "invalidDocument",
      reason: expect.stringContaining("/Contract/Secret"),
    });
  }),
);

it.effect("rejects a provider still building when the print budget ends", () =>
  Effect.gen(function* () {
    const slow = Component.provide(Line, Layer.effect(Letterhead, Effect.never));
    expect(yield* afterBudget(renderDocument(page(slow), {}))).toMatchObject({
      code: "invalidDocument",
      reason: expect.stringContaining("did not finish loading"),
    });
  }),
);

it.effect("rejects partially settled queries, including under redacted state", () =>
  Effect.gen(function* () {
    expect(
      yield* afterBudget(
        renderDocument(SignerList(["1", "2"]), {}).pipe(
          Effect.provide(signers({ "1": "Maria Souza" })),
        ),
      ),
    ).toMatchObject({ code: "invalidDocument", reason: expect.stringContaining("loading") });
    expect(
      yield* afterBudget(renderDocument(SecretSigner, {}).pipe(Effect.provide(signers({})))),
    ).toMatchObject({ code: "invalidDocument" });
  }),
);

it.effect("pins the effect/ui query state shape read for failed queries", () =>
  Effect.gen(function* () {
    const rendered = yield* Renderer.prerender(LookupList, {}, { elements: ["pdf"] }).pipe(
      Effect.provide(lookups),
    );
    expect(rendered.failures).toEqual([]);
    expect(rendered.state["~query"]).toEqual({
      "test/Lookup": [
        [expect.any(String), 0, { name: "Maria Souza" }, expect.any(Number)],
        [expect.any(String), 1, ["no data"], expect.any(Number)],
      ],
    });
  }),
);

it.effect("rejects a query that failed with a typed error", () =>
  Effect.gen(function* () {
    expect(
      yield* Effect.flip(renderDocument(SingleLookup, {}).pipe(Effect.provide(lookups))),
    ).toMatchObject({
      code: "invalidDocument",
      reason: expect.stringContaining("query failed at test/Lookup entry"),
    });
  }),
);

it.effect("rejects a query list with a failed entry", () =>
  Effect.gen(function* () {
    expect(
      yield* Effect.flip(renderDocument(LookupList, {}).pipe(Effect.provide(lookups))),
    ).toMatchObject({
      code: "invalidDocument",
      reason: expect.stringContaining("query failed at test/Lookup entry"),
    });
  }),
);

it.effect("keeps query args and child keys out of failure reasons", () =>
  Effect.gen(function* () {
    const query = yield* Effect.flip(
      renderDocument(SingleLookup, {}).pipe(Effect.provide(lookups)),
    );
    expect(query.reason).toBe("The document view query failed at test/Lookup entry 0");
    const keyed = yield* Effect.flip(renderDocument(Signatories, {}));
    expect(keyed.reason).toContain("/Signatories");
    expect(keyed.reason).toContain("Secret[]");
    expect(keyed.reason).not.toContain(cpf);
  }),
);
