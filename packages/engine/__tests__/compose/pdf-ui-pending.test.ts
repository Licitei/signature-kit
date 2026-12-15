// @effect-diagnostics experimentalApiUsage:off
import { expect, it } from "@effect/vitest";
import { Context, Effect, Layer, Schema } from "effect";
import { Component, Query } from "effect/ui";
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

const SignerName = component({
  name: "SignerName",
  props: Empty,
  model: Empty,
  message: Schema.Never,
  queries: { signer: { query: Signer, args: () => ({ id: "1" }) } },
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

it.effect("renders synchronous providers and intentionally deferred state", () =>
  Effect.gen(function* () {
    const ready = Component.provide(Line, Layer.succeed(Letterhead, { name: "Licitei" }));
    expect((yield* renderDocument(page(ready), {})).pages).toHaveLength(1);
    expect((yield* renderDocument(page(Secret), {})).pages).toHaveLength(1);
  }),
);

it.live(
  "rejects content whose Layer is still building after the print budget",
  () =>
    Effect.gen(function* () {
      const slow = Component.provide(Line, Layer.effect(Letterhead, Effect.never));
      const error = yield* Effect.flip(renderDocument(page(slow), {}));
      expect(error).toMatchObject({ code: "invalidDocument" });
      expect(error.reason).toContain("still loading at /Contract/Line");
    }),
  10_000,
);

it.live(
  "waits for queries inside the print budget and rejects ones that never settle",
  () =>
    Effect.gen(function* () {
      const settled = yield* renderDocument(SignerName, {}).pipe(
        Effect.provide(Signer.toLayer(() => Effect.succeed({ name: "Maria Souza" }))),
      );
      expect(JSON.stringify(settled)).toContain("Maria Souza");
      const error = yield* Effect.flip(
        renderDocument(SignerName, {}).pipe(Effect.provide(Signer.toLayer(() => Effect.never))),
      );
      expect(error).toMatchObject({ code: "invalidDocument" });
      expect(error.reason).toContain("still loading at /SignerName");
    }),
  10_000,
);
