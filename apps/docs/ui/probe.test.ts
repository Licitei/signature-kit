import { expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "@effect/ui";
import { Html, HtmlServer } from "@effect/ui/html";
import { parseContent } from "./content";
import { renderContent } from "./render-content";

const Message = UiSchema.TaggedEnum({ Noop: {} });

const fixture = (source: string) => {
  const page = parseContent(source);
  return Html.component({
    name: "Fixture",
    props: Schema.Struct({}),
    model: Schema.Null,
    message: Message,
  }).make({
    init: () => null,
    update: ($) => $.model,
    view: (h) => h.main(renderContent(page.nodes, h)),
  });
};

it("propagates view defects in non-static mode", async () => {
  const result = await Effect.runPromise(
    HtmlServer.renderToHtml(
      fixture("---\ntitle: X\n---\n\nBefore <Unknown>y</Unknown> after"),
      {},
    ).pipe(Effect.result),
  );
  console.log("non-static result tag:", result._tag, result._tag === "failure" ? String(result.failure) : "ok");
});

it("static mode behavior", async () => {
  const result = await Effect.runPromise(
    HtmlServer.renderToHtml(
      fixture("---\ntitle: X\n---\n\nBefore <Unknown>y</Unknown> after"),
      {},
      { static: true },
    ).pipe(Effect.result),
  );
  console.log("static result tag:", result._tag, result._tag === "failure" ? String(result.failure).slice(0, 200) : JSON.stringify(result.value.html).slice(0, 100));
});
