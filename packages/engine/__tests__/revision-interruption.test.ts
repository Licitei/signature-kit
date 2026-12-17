import { stampingBackendTestLayer } from "./fixtures/pdf-backend.js";
import { codecsTestLayer } from "./fixtures/codecs.js";
import { expect, it } from "@effect/vitest";
import { Batches, batchRuntimeLayer } from "@signature-kit/engine/batches";
import {
  A1Sessions,
  Documents,
  LocalRuntime,
  PdfEngine,
  localRuntimeLayer,
  pdfEngineLayer,
} from "@signature-kit/engine/engine";
import { PdfSignatures, pdfSignaturesLayer } from "@signature-kit/engine/pdf-signatures";
import { stampResolverLayer } from "@signature-kit/engine/pdf-stamps";
import type { RevisionRef } from "@signature-kit/engine/rpc";
import type { signingHandlersLayer } from "@signature-kit/engine/rpc-signing-handlers";
import { Handle } from "@signature-kit/engine/rpc-signing";
import type { A1SessionInfo, LocalError } from "@signature-kit/engine/rpc-signing";
import type { toolsHandlersLayer } from "@signature-kit/engine/rpc-tools-handlers";
import {
  evidenceFetcherHttpLayer,
  networkPolicyLayer,
  requestTimestampForImprint,
} from "@signature-kit/engine/evidence-fetcher";
import { Effect, Exit, Layer, Option, Redacted, Stream } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import { FetchHttpClient } from "effect/http";
import { existingField } from "../../../tooling/testing/cosign.js";
import {
  localEvidenceServers,
  validationFixture,
} from "../../../tooling/testing/evidence-servers.js";
import { interruptAtYield } from "../../../tooling/testing/interrupt-at-yield.js";
import { readFile } from "node:fs/promises";

type Carries<A> = A extends RevisionRef
  ? true
  : A extends ArrayBufferView | Date | ((...args: never[]) => unknown)
    ? false
    : A extends ReadonlyArray<infer Item>
      ? Carries<Item>
      : A extends object
        ? { [K in keyof A]-?: Carries<A[K]> }[keyof A]
        : false;
type Answer<Method> = Method extends (...args: never[]) => infer Result
  ? Answer<Result>
  : Method extends Effect.Effect<infer A, infer _E, infer _R>
    ? A
    : Method extends Stream.Stream<infer A, infer _E, infer _R>
      ? A
      : never;
type RevisionMethods<Name extends string, Service> = {
  [K in keyof Service & string]: true extends Carries<Answer<Service[K]>> ? `${Name}.${K}` : never;
}[keyof Service & string];
type Served = Layer.Services<typeof toolsHandlersLayer | ReturnType<typeof signingHandlersLayer>>;
type MethodsOf<Service> = Service extends {
  readonly key: `@signature-kit/engine/${infer Name}`;
  readonly Service: infer Shape;
}
  ? RevisionMethods<Name, Shape>
  : never;
type RevisionMethod = MethodsOf<Served>;

type Fixture = {
  readonly source: RevisionRef;
  readonly session: A1SessionInfo;
};
type Services = Documents | PdfEngine | PdfSignatures | Batches;
type Attempt = {
  readonly run: Effect.Effect<unknown, LocalError, Services>;
  readonly cleanup?: Effect.Effect<unknown, LocalError, Services>;
  readonly delivers?: false;
};
type Case = (
  fixture: Fixture,
) => Effect.Effect<
  { readonly attempt: Effect.Effect<Attempt, LocalError, Services> },
  LocalError,
  Services
>;

const always =
  (run: (fixture: Fixture) => Attempt["run"], delivers?: false): Case =>
  (fixture) =>
    Effect.succeed({
      attempt: Effect.succeed({
        run: run(fixture),
        ...(delivers === undefined ? {} : { delivers }),
      }),
    });
const repositoryFile = (path: string) =>
  Effect.promise(
    async () => new Uint8Array(await readFile(new URL(`../../../${path}`, import.meta.url))),
  );
const field = { name: "Interrupted", page: 0, rect: [48, 48, 288, 128] } as const;

const timestampToken = (revision: RevisionRef) =>
  Effect.gen(function* () {
    const servers = yield* localEvidenceServers;
    return yield* requestTimestampForImprint({
      imprint: yield* PdfSignatures.use((pdf) => pdf.prepareDocumentTimestamp(revision)),
      tsaUrl: servers.tsaUrl,
      trustedRoots: [yield* validationFixture("ca.der")],
      hashAlgorithm: "sha256",
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      evidenceFetcherHttpLayer.pipe(
        Layer.provide([
          FetchHttpClient.layer,
          networkPolicyLayer({ allowPrivateHosts: true }),
          Digest.layerWebCrypto,
          codecsTestLayer,
        ]),
      ),
    ),
    Effect.provide([
      codecsTestLayer,
      SecureRandom.layerWebCrypto,
      Digest.layerWebCrypto,
      Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
    ]),
    Effect.orDie,
  );

const cases = {
  "Documents.open": always(({ source }) =>
    Documents.use((documents) =>
      Effect.flatMap(documents.read(source), (bytes) => documents.open(bytes)),
    ),
  ),
  "Documents.openBlob": always(() =>
    Documents.use((documents) => documents.openBlob(new Blob(["%PDF-1.7"]))),
  ),
  "Documents.retain": always(({ source }) =>
    Documents.use((documents) => documents.retain(source)),
  ),
  "PdfEngine.optimize": always(({ source }) => PdfEngine.use((pdf) => pdf.optimize(source))),
  "PdfEngine.transform": always(({ source }) =>
    PdfEngine.use((pdf) =>
      pdf.transform(source, [{ op: "rotate", pages: [{ start: 0, end: 0 }], degrees: 90 }]),
    ),
  ),
  "PdfEngine.split": always(({ source }) =>
    PdfEngine.use((pdf) => pdf.split(source, { kind: "everyPages", pages: 1 })),
  ),
  "PdfEngine.merge": () =>
    Effect.gen(function* () {
      const plain = yield* Documents.use((documents) =>
        Effect.flatMap(
          repositoryFile("crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"),
          (pdf) => documents.open(pdf),
        ),
      );
      return {
        attempt: Effect.succeed({
          run: PdfEngine.use((pdf) =>
            pdf.merge({ sources: [{ revision: plain }, { revision: plain }] }),
          ),
        }),
      };
    }),
  "PdfEngine.redact": always(({ source }) =>
    PdfEngine.use((pdf) =>
      pdf.redact({
        revision: source,
        request: { targets: [{ pageIndex: 0, rects: [[10, 10, 40, 40]] }] },
      }),
    ),
  ),
  "PdfEngine.sanitize": always(({ source }) =>
    PdfEngine.use((pdf) => pdf.sanitize({ revision: source })),
  ),
  "PdfEngine.decrypt": always(({ source }) =>
    PdfEngine.use((pdf) => pdf.decrypt({ revision: source, password: Redacted.make("") })),
  ),
  "PdfEngine.optimizeToTarget": always(({ source }) =>
    PdfEngine.use((pdf) =>
      pdf.optimizeToTarget({ revision: source, targetMaxBytes: source.byteLength }),
    ),
  ),
  "PdfEngine.fitPdf": always(
    ({ source }) =>
      PdfEngine.use((pdf) => pdf.fitPdf(source, { maxBytes: 64, split: true })).pipe(Effect.scoped),
    false,
  ),
  "PdfSignatures.addFields": always(({ source }) =>
    PdfSignatures.use((pdf) => pdf.addFields(source, [field])),
  ),
  "PdfSignatures.addRubricFields": always(({ source }) =>
    PdfSignatures.use((pdf) => pdf.addRubricFields(source, [{ ...field, name: "rubric-owner" }])),
  ),
  "PdfSignatures.addValidationData": ({ source }) =>
    Effect.gen(function* () {
      const evidence = { certificates: [yield* validationFixture("ca.der")], ocsp: [], crls: [] };
      return {
        attempt: Effect.succeed({
          run: PdfSignatures.use((pdf) =>
            pdf.addValidationData(source, { ...evidence, vriKey: "A".repeat(40) }),
          ),
        }),
      };
    }),
  "PdfSignatures.addDocumentTimestamp": ({ source }) =>
    Effect.map(timestampToken(source), (token) => ({
      attempt: Effect.succeed({
        run: PdfSignatures.use((pdf) => pdf.addDocumentTimestamp(source, token)),
      }),
    })),
  "PdfSignatures.prepare": always(({ source, session }) =>
    PdfSignatures.use((pdf) => pdf.prepare(source, existingField(session, "Contratante"))),
  ),
  "PdfSignatures.confirm": ({ source, session }) =>
    Effect.succeed({
      attempt: Effect.gen(function* () {
        const pdf = yield* PdfSignatures;
        const { preparationId, previewRevision } = yield* pdf.prepare(
          source,
          existingField(session, "Contratante"),
        );
        return {
          run: pdf.confirm(preparationId),
          cleanup: pdf
            .release(preparationId)
            .pipe(
              Effect.andThen(
                Documents.use((documents) => documents.release(previewRevision.handle)),
              ),
            ),
        };
      }),
    }),
  "Batches.prepare": always(({ source, session }) =>
    Batches.use((batches) =>
      batches.prepare({
        session,
        template: { field: { kind: "existing", name: "Contratante" }, policy: "cades" },
        documents: [{ itemId: "one", revision: source }],
      }),
    ),
  ),
  "Batches.confirm": "the batch owns its revisions",
  "Batches.cancel": "the batch owns its revisions",
  "Batches.retry": "the batch owns its revisions",
  "Batches.snapshot": "the batch owns its revisions",
  "Batches.events": "the batch owns its revisions",
  "Batches.release": "the batch owns its revisions",
} satisfies Record<RevisionMethod, Case | "the batch owns its revisions">;

const countedRandom = () => {
  const state = { issued: 0 };
  const bytesAt = (index: number, size: number) => {
    const bytes = new Uint8Array(size);
    new DataView(bytes.buffer).setUint32(0, index, true);
    bytes[size - 1] = 0xa5;
    return bytes;
  };
  const random = SecureRandom.make((size) => {
    state.issued += 1;
    return bytesAt(state.issued, size);
  });
  const since = (from: number) =>
    Effect.suspend(() =>
      Effect.forEach(
        Array.from({ length: state.issued - from }, (_, index) => from + index + 1),
        (index) => SecureRandom.make((size) => bytesAt(index, size)).uuidV4(),
      ),
    );
  return { random, since, state };
};

const runtime = (random: SecureRandom.SecureRandom["Service"]) =>
  batchRuntimeLayer().pipe(
    Layer.provideMerge(stampResolverLayer),
    Layer.provideMerge(pdfSignaturesLayer),
    Layer.provideMerge(pdfEngineLayer),
    Layer.provideMerge(
      localRuntimeLayer().pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Digest.layerWebCrypto,
            Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
            Layer.succeed(SecureRandom.SecureRandom, random),
            codecsTestLayer,
          ),
        ),
      ),
    ),
    Layer.provideMerge(stampingBackendTestLayer),
  );

const sweep = (prepareCase: Case) => {
  const { random, since, state } = countedRandom();
  return Effect.gen(function* () {
    const documents = yield* Documents;
    const engine = yield* PdfEngine;
    const { instanceId } = yield* LocalRuntime;
    const source = yield* documents.open(
      yield* repositoryFile("tooling/testing/fixtures/cosign/sent.pdf"),
    );
    const session = yield* A1Sessions.use((sessions) =>
      Effect.flatMap(validationFixture("signer.p12"), (pfx) =>
        sessions.open({ pfx: Redacted.make(pfx), password: Redacted.make("changeit") }),
      ),
    );
    const { attempt } = yield* prepareCase({ source, session });
    const liveSince = (from: number) =>
      Effect.flatMap(since(from), (ids) =>
        Effect.filter(
          ids.map((id) => Handle.make(`${instanceId}/${id}`)),
          (handle) => Effect.map(Effect.exit(documents.export(handle)), Exit.isSuccess),
        ),
      );
    const at = (point: number) =>
      Effect.gen(function* () {
        const { run, cleanup, delivers } = yield* attempt;
        const from = state.issued;
        const result = yield* interruptAtYield(run, point).pipe(Effect.timeoutOption("5 seconds"));
        const answer = yield* engine.inspect(source.handle).pipe(Effect.timeoutOption("5 seconds"));
        if (Option.isNone(result) || Option.isNone(answer))
          return { deadlocked: true, interrupted: true, leaked: false };
        expect(answer.value.pageCount).toBe(1);
        const alive = yield* liveSince(from);
        const { exit } = result.value;
        if (Exit.isSuccess(exit)) expect(alive.length > 0).toBe(delivers !== false);
        else if (!Exit.hasInterrupts(exit)) return yield* Effect.failCause(exit.cause);
        yield* Effect.forEach(alive, (handle) => documents.release(handle), { discard: true });
        if (cleanup !== undefined) yield* cleanup;
        return {
          deadlocked: false,
          interrupted: Exit.isFailure(exit),
          leaked: Exit.isFailure(exit) && alive.length > 0,
        };
      });
    const warm = yield* at(0);
    expect(warm).toEqual({ deadlocked: false, interrupted: false, leaked: false });
    const outcomes = yield* Stream.iterate(1, (point) => point + 1).pipe(
      Stream.mapEffect((point) => Effect.map(at(point), (outcome) => ({ point, ...outcome }))),
      Stream.takeUntil(({ deadlocked, interrupted }) => deadlocked || !interrupted),
      Stream.runCollect,
    );
    return {
      swept: outcomes.length,
      deadlocked: outcomes.filter(({ deadlocked }) => deadlocked).map(({ point }) => point),
      leaked: outcomes.filter(({ leaked }) => leaked).map(({ point }) => point),
    };
  }).pipe(Effect.provide(runtime(random)));
};

const sweeps: ReadonlyArray<readonly [string, Case | string]> = Object.entries(cases);
for (const [method, definition] of sweeps)
  if (typeof definition !== "string")
    it.live(
      `leaves no revision behind and keeps the engine answering wherever ${method} is interrupted`,
      () =>
        Effect.gen(function* () {
          const { swept, ...problems } = yield* sweep(definition);
          expect(problems).toEqual({ deadlocked: [], leaked: [] });
          expect(swept).toBeGreaterThan(10);
        }),
      300_000,
    );
