import { describe, expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import * as Transferable from "effect/workers/Transferable";
import { BatchTransitionSchema, nextBatchState } from "../dist/batches.js";
import type { BatchTransition } from "../dist/batches.js";
import { BatchState } from "../dist/contracts/signing.js";
import { LocalServerRpcs } from "../dist/rpc.js";

const bounded = { arbitrary: { runs: 40, size: 8 } };

const Events = Schema.Array(BatchTransitionSchema).check(Schema.isMaxLength(24));

type Step = {
  readonly from: BatchState;
  readonly event: BatchTransition;
  readonly to: BatchState;
};

const accepted = (start: BatchState, events: ReadonlyArray<BatchTransition>) =>
  events.reduce<{ readonly state: BatchState; readonly steps: ReadonlyArray<Step> }>(
    ({ state, steps }, event) => {
      const to = nextBatchState(state, event);
      return to === undefined
        ? { state, steps }
        : { state: to, steps: [...steps, { from: state, event, to }] };
    },
    { state: start, steps: [] },
  ).steps;

describe("batch transition rules", () => {
  it.prop(
    "a transition always moves to a different declared state",
    { state: BatchState, event: BatchTransitionSchema },
    ({ state, event }) => {
      const next = nextBatchState(state, event);
      return next === undefined || (next !== state && BatchState.literals.includes(next));
    },
  );

  it.prop(
    "cancelled and failed batches reject every event sequence",
    { state: Schema.Literals(["cancelled", "failed"]), events: Events },
    ({ state, events }) => accepted(state, events).length === 0,
    bounded,
  );

  it.prop(
    "a batch never returns to preparing and enters review at most once",
    { start: BatchState, events: Events },
    ({ start, events }) => {
      const states = accepted(start, events).map(({ to }) => to);
      return (
        !states.includes("preparing") && states.filter((state) => state === "reviewing").length <= 1
      );
    },
    bounded,
  );

  it.prop(
    "a batch reaches a terminal state only from draining, and leaves one only by retrying a completed batch",
    { start: BatchState, events: Events },
    ({ start, events }) =>
      accepted(start, events).every(({ from, event, to }) => {
        const leavesTerminal = from === "completed" || from === "cancelled" || from === "failed";
        const entersTerminal = to === "completed" || to === "cancelled";
        return (
          (!leavesTerminal || (from === "completed" && event === "Retry" && to === "confirming")) &&
          (!entersTerminal || from === "draining") &&
          (to !== "failed" || from === "draining" || from === "preparing")
        );
      }),
    bounded,
  );

  it.prop("every state can still reach a terminal state", { state: BatchState }, ({ state }) => {
    const terminal = new Set<BatchState>(["completed", "cancelled", "failed"]);
    const reachable = BatchState.literals.reduce<ReadonlySet<BatchState>>(
      (seen) =>
        new Set([
          ...seen,
          ...[...seen].flatMap((from) =>
            BatchTransitionSchema.literals
              .map((event) => nextBatchState(from, event))
              .filter((to): to is BatchState => to !== undefined),
          ),
        ]),
      new Set([state]),
    );
    return [...reachable].some((candidate) => terminal.has(candidate));
  });
});

const transportable: ReadonlyArray<readonly [string, "payload" | "success"]> = [
  ["DocumentsOpen", "payload"],
  ["DocumentsExport", "success"],
  ["DocumentsExportZip", "payload"],
  ["A1Open", "payload"],
  ["A1Read", "payload"],
  ["A1Details", "success"],
  ["BatchConfirm", "payload"],
  ["BatchRetry", "payload"],
  ["BatchSnapshot", "success"],
  ["PdfConfirm", "payload"],
  ["PdfComposeDocument", "payload"],
  ["PdfValidationReport", "payload"],
  ["PdfVerify", "success"],
  ["ParserParseXlsx", "payload"],
  ["ParserWriteXlsx", "success"],
  ["ParserZipCreate", "payload"],
  ["ZipExtract", "payload"],
  ["RegisterFonts", "payload"],
];

const binary = (value: unknown) =>
  JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Uint8Array ? { bytes: Array.from(item) } : item,
  );

describe("transportable RPC payloads", () => {
  for (const [tag, kind] of transportable) {
    const rpc = LocalServerRpcs.requests.get(tag) ?? expect.fail(`Unknown RPC ${tag}`);
    const schema: Schema.Codec<unknown, unknown> =
      kind === "payload" ? rpc.payloadSchema : rpc.successSchema;
    const encode = Schema.encodeUnknownEffect(schema);
    const decode = Schema.decodeUnknownEffect(schema);

    it.effect.prop(
      `${tag} ${kind} survives a worker transfer`,
      { value: schema },
      ({ value }) =>
        Effect.gen(function* () {
          const collector = yield* Transferable.makeCollector;
          const encoded = yield* encode(value).pipe(
            Effect.provideService(Transferable.Collector, collector),
          );
          const expected = binary(encoded);
          const copy = structuredClone({ encoded, transfer: yield* collector.read });
          const received = structuredClone(copy.encoded, { transfer: copy.transfer });
          expect(
            copy.transfer.every((item) => !(item instanceof ArrayBuffer) || item.byteLength === 0),
          ).toBe(true);
          const decoded = yield* decode(received);
          expect(binary(yield* encode(decoded))).toBe(expected);
          expect(binary(yield* encode(value))).toBe(expected);
        }),
      bounded,
    );
  }
});
