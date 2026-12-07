import { Mount } from "@effect/ui";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { LocalError, LocalErrorCode, localErrorMessages } from "@signature-kit/engine/rpc";
import type { BatchPrepareInput, BatchSnapshot } from "@signature-kit/engine/rpc";
import { contractTemplate } from "@signature-kit/engine/templates";
import { Effect, Redacted, Schema, Scope, Stream } from "effect";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { shell } from "./styles/shell";
import { cx } from "./styles";

const DemoItem = Schema.Struct({
  itemId: Schema.String,
  url: Schema.optional(Schema.String),
  reason: Schema.optional(LocalErrorCode),
});
const Loading = Schema.TaggedStruct("loading", {});
const Input = Schema.TaggedStruct("input", {});
const Review = Schema.TaggedStruct("review", { items: Schema.Array(DemoItem) });
const Finished = Schema.TaggedStruct("finished", { items: Schema.Array(DemoItem) });
const Errored = Schema.TaggedStruct("error", { detail: Schema.String });
export const BatchDemoState = Schema.Union([Loading, Input, Review, Finished, Errored]);
export type BatchDemoState = typeof BatchDemoState.Type;
export const initialBatchDemo: BatchDemoState = Loading.make({});

const submit = (element: Element, phase: string) =>
  Stream.fromEventListener<Event>(element, "submit").pipe(
    Stream.filter((event) => event.target === element.querySelector(`form[data-phase="${phase}"]`)),
    Stream.mapEffect((event) =>
      Effect.sync(() => {
        event.preventDefault();
      }),
    ),
    Stream.take(1),
  );

export const BatchDemoMount = Mount.makeStream(
  "BatchDemoMount",
  { args: {} },
  (element: HTMLElement) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const client = yield* LocalClient;
        const scope = yield* Effect.scope;
        const itemLinks = (batch: BatchSnapshot) =>
          Effect.forEach(batch.items, (item) =>
            Effect.gen(function* () {
              const revision = item.receipt?.signedRevision ?? item.preparation?.previewRevision;
              if (revision === undefined) return { itemId: item.itemId, reason: item.reason };
              const bytes = yield* client.exportDocument(revision.handle);
              const url = yield* Scope.provide(
                Effect.acquireRelease(
                  Effect.sync(() =>
                    URL.createObjectURL(new Blob([bytes], { type: "application/pdf" })),
                  ),
                  (url) => Effect.sync(() => URL.revokeObjectURL(url)),
                ),
                scope,
              );
              return { itemId: item.itemId, url };
            }),
          );
        const prepare = Effect.gen(function* () {
          const input = element.querySelector<HTMLInputElement>("#batch-certificate");
          const password = element.querySelector<HTMLInputElement>("#batch-password");
          const file = input?.files?.[0];
          if (file === undefined || password === null)
            return yield* new LocalError({ code: "invalidPkcs12" });
          const secret = Redacted.make(password.value);
          password.value = "";
          const pfx = yield* Effect.tryPromise({
            try: async () => Redacted.make(new Uint8Array(await file.arrayBuffer())),
            catch: () => new LocalError({ code: "invalidPkcs12" }),
          });
          const session = yield* client.openA1({ pfx, password: secret });
          const openContract = (itemId: string) =>
            Effect.acquireRelease(client.composePdf({ document: contractTemplate() }), (revision) =>
              client.releaseDocument(revision.handle).pipe(Effect.ignore),
            ).pipe(Effect.map((revision) => ({ itemId, revision })));
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const first = yield* openContract("1");
              const second = yield* openContract("2");
              const third = yield* openContract("3");
              const documents: BatchPrepareInput["documents"] = [first, second, third];
              return yield* client.prepareBatch({
                documents,
                session,
                template: {
                  field: { kind: "existing", name: "assinatura-contratante" },
                  appearance: { kind: "visible" },
                  policy: "cades",
                },
              });
            }),
          );
        });
        return Stream.concat(
          Stream.succeed(Input.make({})),
          submit(element, "prepare").pipe(
            Stream.mapEffect(() => prepare),
            Stream.flatMap((batch) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  const ready = yield* itemLinks(batch);
                  const finish = Effect.gen(function* () {
                    const checked = new Set(
                      Array.from(
                        element.querySelectorAll<HTMLInputElement>(
                          "input[name=batch-item]:checked",
                        ),
                        ({ value }) => value,
                      ),
                    );
                    const [first, ...rest] = batch.items.flatMap(({ itemId, preparation }) =>
                      preparation !== undefined && checked.has(itemId)
                        ? [{ itemId, preparationId: preparation.preparationId }]
                        : [],
                    );
                    if (first === undefined)
                      return yield* new LocalError({ code: "batchSelection" });
                    yield* client.confirmBatch(batch.batchId, [first, ...rest]);
                    yield* client.batchEvents(batch.batchId).pipe(Stream.runDrain);
                    const result = yield* client.batchSnapshot(batch.batchId);
                    if (result.reason !== undefined)
                      return yield* new LocalError({ code: result.reason });
                    const items = yield* itemLinks(result);
                    yield* client.releaseBatch(batch.batchId);
                    yield* client.closeA1();
                    return Finished.make({ items });
                  });
                  return Stream.concat(
                    Stream.succeed(Review.make({ items: ready })),
                    submit(element, "confirm").pipe(Stream.mapEffect(() => finish)),
                  );
                }),
              ),
            ),
          ),
        ).pipe(Stream.concat(Stream.never));
      }),
    ).pipe(
      Stream.provide(
        localClientLayer(
          () => new Worker(new URL("./compose-worker.ts", import.meta.url), { type: "module" }),
        ),
      ),
      Stream.catch((error: LocalError) =>
        Stream.succeed(Errored.make({ detail: localErrorMessages["pt-BR"][error.code] })),
      ),
    ),
);

export const batchDemoView = <Msg>(
  h: Html.H<Msg>,
  batch: BatchDemoState,
  pt: boolean,
  mount: View.Input<Msg>,
): View.Input<Msg> =>
  h.div.children(
    mount,
    h.form
      .attr("data-phase", "prepare")
      .attr("hidden", batch._tag !== "input" ? "" : undefined)
      .children(
        h.p.children(
          h.label
            .attr("for", "batch-certificate")
            .children(pt ? "Certificado A1" : "A1 certificate"),
        ),
        h.p.children(
          h.input
            .attr("id", "batch-certificate")
            .attr("type", "file")
            .attr("accept", ".p12,.pfx")
            .attr("required", ""),
        ),
        h.p.children(
          h.label
            .attr("for", "batch-password")
            .children(pt ? "Senha do certificado" : "Certificate password"),
        ),
        h.p.children(
          h.input.attr("id", "batch-password").attr("type", "password").attr("required", ""),
        ),
        h.button
          .attr("type", "submit")
          .attr("class", cx(shell.primarySmall))
          .children(pt ? "Preparar três contratos" : "Prepare three contracts"),
      ),
    batch._tag === "review" || batch._tag === "finished"
      ? h.form.attr("data-phase", "confirm").children(
          h.ul.children(
            batch.items.map((item) =>
              h.li.children(
                batch._tag === "review" && item.url !== undefined
                  ? [
                      h.input
                        .attr("id", `batch-item-${item.itemId}`)
                        .attr("type", "checkbox")
                        .attr("name", "batch-item")
                        .attr("value", item.itemId)
                        .attr("checked", ""),
                      h.label
                        .attr("for", `batch-item-${item.itemId}`)
                        .children(pt ? "Incluir " : "Include "),
                    ]
                  : null,
                item.url === undefined
                  ? h.span.children(
                      `#${item.itemId} ${item.reason === undefined ? "" : localErrorMessages["pt-BR"][item.reason]}`,
                    )
                  : (batch._tag === "review"
                      ? h.a.attr("href", item.url).attr("target", "_blank").attr("rel", "noopener")
                      : h.a.attr("href", item.url).attr("download", `contract-${item.itemId}.pdf`)
                    ).children(
                      `${batch._tag === "review" ? (pt ? "Revisar" : "Review") : pt ? "Baixar" : "Download"} PDF #${item.itemId}`,
                    ),
              ),
            ),
          ),
          batch._tag === "review" && batch.items.some((item) => item.url !== undefined)
            ? h.button
                .attr("type", "submit")
                .attr("class", cx(shell.primarySmall))
                .children(pt ? "Assinar selecionados" : "Sign selected")
            : null,
        )
      : null,
    batch._tag === "error" ? h.p.attr("role", "alert").children(batch.detail) : null,
  );
