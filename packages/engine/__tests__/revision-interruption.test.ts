import { expect, it } from "@effect/vitest";
import { Batches } from "@signature-kit/engine/batches";
import { A1Sessions, Documents, PdfEngine } from "@signature-kit/engine/engine";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import type { RevisionRef } from "@signature-kit/engine/rpc";
import type { signingHandlersLayer } from "@signature-kit/engine/rpc-signing-handlers";
import type { A1SessionInfo, LocalError } from "@signature-kit/engine/rpc-signing";
import type { toolsHandlersLayer } from "@signature-kit/engine/rpc-tools-handlers";
import { requestTimestampForImprint } from "@signature-kit/engine/evidence-fetcher";
import { signIcpBrasilPdf } from "@signature-kit/engine/icp-brasil";
import type { IcpBrasilPdfOptions } from "@signature-kit/engine/icp-brasil";
import { makeFitPdf } from "@signature-kit/engine/rpc";
import { Effect, Exit, Option, Redacted } from "effect";
import type { Layer, Stream } from "effect";
import { createPages } from "../../../tooling/testing/fixtures/local/pdf.js";
import {
  countedRuntime,
  pointsWhere,
  repositoryFile,
  sweepPoints,
} from "./fixtures/interruption.js";
import type { Outcome } from "./fixtures/interruption.js";
import { existingField } from "../../../tooling/testing/cosign.js";
import { validationFixture } from "../../../tooling/testing/evidence-servers.js";
import { inProcessEvidenceServers } from "./fixtures/evidence.js";
import { interruptAtYield } from "../../../tooling/testing/interrupt-at-yield.js";

type Carries<A, Depth extends 0[] = []> = 0 extends 1 & A
  ? false
  : Depth["length"] extends 5
    ? false
    : A extends RevisionRef
      ? true
      : A extends ArrayBufferView | Date | ((...args: never[]) => unknown)
        ? false
        : A extends ReadonlyArray<infer Item>
          ? Carries<Item, [...Depth, 0]>
          : A extends object
            ? { [K in keyof A]-?: Carries<A[K], [...Depth, 0]> }[keyof A]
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
const modules = {
  ".": () => import("@signature-kit/engine"),
  "./rpc": () => import("@signature-kit/engine/rpc"),
  "./rpc-signing": () => import("@signature-kit/engine/rpc-signing"),
  "./contracts/rpc": () => import("@signature-kit/engine/contracts/rpc"),
  "./contracts/signing": () => import("@signature-kit/engine/contracts/signing"),
  "./engine": () => import("@signature-kit/engine/engine"),
  "./placement": () => import("@signature-kit/engine/placement"),
  "./signature-placement": () => import("@signature-kit/engine/signature-placement"),
  "./vision": () => import("@signature-kit/engine/vision"),
  "./vision-cpu": () => import("@signature-kit/engine/vision-cpu"),
  "./extract-text": () => import("@signature-kit/engine/extract-text"),
  "./rpc-signing-handlers": () => import("@signature-kit/engine/rpc-signing-handlers"),
  "./rpc-tools-handlers": () => import("@signature-kit/engine/rpc-tools-handlers"),
  "./pdf-signatures": () => import("@signature-kit/engine/pdf-signatures"),
  "./evidence-fetcher": () => import("@signature-kit/engine/evidence-fetcher"),
  "./pdf-verification": () => import("@signature-kit/engine/pdf-verification"),
  "./document-validation": () => import("@signature-kit/engine/document-validation"),
  "./validation-presentation": () => import("@signature-kit/engine/validation-presentation"),
  "./verification-link": () => import("@signature-kit/engine/verification-link"),
  "./pdf-validation-report": () => import("@signature-kit/engine/pdf-validation-report"),
  "./events": () => import("@signature-kit/engine/events"),
  "./node": () => import("@signature-kit/engine/node"),
  "./parsers": () => import("@signature-kit/engine/parsers"),
  "./wasm/parsers-zip": () => import("@signature-kit/engine/wasm/parsers-zip"),
  "./node-vision": () => import("@signature-kit/engine/node-vision"),
  "./wasm/config": () => import("@signature-kit/engine/wasm/config"),
  "./wasm/tool-schemas": () => import("@signature-kit/engine/wasm/tool-schemas"),
  "./wasm/pdf-core": () => import("@signature-kit/engine/wasm/pdf-core"),
  "./wasm/browser": () => import("@signature-kit/engine/wasm/browser"),
  "./wasm/tools-browser": () => import("@signature-kit/engine/wasm/tools-browser"),
  "./wasm/pdf-signing-core": () => import("@signature-kit/engine/wasm/pdf-signing-core"),
  "./wasm/signing-browser": () => import("@signature-kit/engine/wasm/signing-browser"),
  "./wasm/file": () => import("@signature-kit/engine/wasm/file"),
  "./wasm/trace": () => import("@signature-kit/engine/wasm/trace"),
  "./errors": () => import("@signature-kit/engine/errors"),
  "./cades": () => import("@signature-kit/engine/cades"),
  "./icp-brasil": () => import("@signature-kit/engine/icp-brasil"),
  "./a1-raw": () => import("@signature-kit/engine/a1-raw"),
  "./wasm/codecs": () => import("@signature-kit/engine/wasm/codecs"),
  "./wasm/display-list": () => import("@signature-kit/engine/wasm/display-list"),
  "./compose": () => import("@signature-kit/engine/compose"),
  "./wasm/compose": () => import("@signature-kit/engine/wasm/compose"),
  "./fonts": () => import("@signature-kit/engine/fonts"),
  "./wasm/fonts": () => import("@signature-kit/engine/wasm/fonts"),
  "./graphics": () => import("@signature-kit/engine/graphics"),
  "./letterheads": () => import("@signature-kit/engine/letterheads"),
  "./batches": () => import("@signature-kit/engine/batches"),
  "./markdown": () => import("@signature-kit/engine/markdown"),
  "./rich-text": () => import("@signature-kit/engine/rich-text"),
  "./pdf-ui": () => import("@signature-kit/engine/pdf-ui"),
  "./pdf-blocks": () => import("@signature-kit/engine/pdf-blocks"),
  "./pdf-letterheads": () => import("@signature-kit/engine/pdf-letterheads"),
  "./stamp": () => import("@signature-kit/engine/stamp"),
  "./signatories": () => import("@signature-kit/engine/signatories"),
  "./pdf-stamps": () => import("@signature-kit/engine/pdf-stamps"),
  "./pdf-images": () => import("@signature-kit/engine/pdf-images"),
};
type StandaloneOperations<Module> = {
  [Name in keyof Module & string]: true extends Carries<Answer<Module[Name]>> ? Name : never;
}[keyof Module & string];
type StandaloneOperation = {
  [Path in keyof typeof modules]: StandaloneOperations<Awaited<ReturnType<(typeof modules)[Path]>>>;
}[keyof typeof modules];

type Fixture = {
  readonly source: RevisionRef;
  readonly session: A1SessionInfo;
  readonly servers: Effect.Success<typeof inProcessEvidenceServers>;
};
type Services = Layer.Success<ReturnType<typeof countedRuntime>["layer"]>;
type SigningError = Effect.Error<ReturnType<typeof signIcpBrasilPdf>>;
type Attempt = {
  readonly run: Effect.Effect<unknown, SigningError, Services>;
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
const field = { name: "Interrupted", page: 0, rect: [48, 48, 288, 128] } as const;

const timestampToken = ({ source, servers }: Fixture) =>
  Effect.gen(function* () {
    return yield* requestTimestampForImprint({
      imprint: yield* PdfSignatures.use((pdf) => pdf.prepareDocumentTimestamp(source)),
      tsaUrl: servers.tsaUrl,
      trustedRoots: [yield* validationFixture("ca.der")],
      hashAlgorithm: "sha256",
    });
  }).pipe(Effect.orDie);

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
  "PdfSignatures.addDocumentTimestamp": (fixture) =>
    Effect.map(timestampToken(fixture), (token) => ({
      attempt: Effect.succeed({
        run: PdfSignatures.use((pdf) => pdf.addDocumentTimestamp(fixture.source, token)),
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

const icpBrasil =
  (policy: IcpBrasilPdfOptions["policy"]): Case =>
  ({ source, session, servers }) =>
    Effect.gen(function* () {
      const root = yield* validationFixture("ca.der");
      const input = {
        session,
        field: { kind: "existing", name: "Contratante" },
        appearance: { kind: "visible" },
      } as const;
      const timestamp = { tsaUrl: servers.tsaUrl, trustedRoots: [root] } as const;
      const validation = { trustedRoots: [root], ocspUrl: servers.ocspUrl } as const;
      return {
        attempt: Effect.succeed({
          run:
            policy === "AD-RB"
              ? signIcpBrasilPdf(source, { ...input, policy })
              : policy === "AD-RT"
                ? signIcpBrasilPdf(source, { ...input, policy, timestamp })
                : signIcpBrasilPdf(source, { ...input, policy, timestamp, validation }),
        }),
      };
    });

const standalone = {
  signIcpBrasilPdf: {
    "AD-RB": icpBrasil("AD-RB"),
    "AD-RT": icpBrasil("AD-RT"),
    "AD-RV": icpBrasil("AD-RV"),
    "AD-RA": icpBrasil("AD-RA"),
  },
  makeFitPdf: {
    split: () =>
      Effect.gen(function* () {
        const documents = yield* Documents;
        const pdf = yield* PdfEngine;
        const pages = yield* documents.open(createPages(4));
        const fitPdf = makeFitPdf(
          documents,
          (revision, targetMaxBytes) => pdf.optimizeToTarget({ revision, targetMaxBytes }),
          pdf.split,
        );
        return {
          attempt: Effect.succeed({
            run: Effect.scoped(
              fitPdf(pages, { maxBytes: 64, split: true }).pipe(
                Effect.tap(({ parts }) =>
                  Effect.sync(() => expect(parts.length).toBeGreaterThan(1)),
                ),
              ),
            ),
            delivers: false,
          }),
        };
      }),
  },
} satisfies Record<StandaloneOperation, Record<string, Case>>;

const sweep = (prepareCase: Case) =>
  sweepPoints<Outcome, SigningError, never>((collect) => {
    const { state, layer, liveSince } = countedRuntime();
    return Effect.gen(function* () {
      const documents = yield* Documents;
      const engine = yield* PdfEngine;
      const source = yield* documents.open(
        yield* repositoryFile("tooling/testing/fixtures/cosign/sent.pdf"),
      );
      const session = yield* A1Sessions.use((sessions) =>
        Effect.flatMap(validationFixture("signer.p12"), (pfx) =>
          sessions.open({ pfx: Redacted.make(pfx), password: Redacted.make("changeit") }),
        ),
      );
      const { attempt } = yield* prepareCase({
        source,
        session,
        servers: yield* inProcessEvidenceServers,
      });
      const at = (point: number) =>
        Effect.gen(function* () {
          const { run, cleanup, delivers } = yield* attempt;
          const from = state.issued;
          const result = yield* interruptAtYield(run, point).pipe(
            Effect.timeoutOption("5 seconds"),
          );
          const answer = yield* engine
            .inspect(source.handle)
            .pipe(Effect.timeoutOption("5 seconds"));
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
      return yield* collect(at);
    }).pipe(Effect.scoped, Effect.provide(layer, { local: true }));
  });

it("sweeps the standalone operations of every module the package exports", async () => {
  const manifest = await import("../package.json", { with: { type: "json" } });
  expect(
    Object.entries(manifest.default.exports)
      .filter(([, target]) => typeof target !== "string")
      .map(([path]) => path)
      .toSorted(),
  ).toEqual(Object.keys(modules).toSorted());
});

const sweeps: ReadonlyArray<readonly [string, Case | string]> = [
  ...Object.entries(cases),
  ...Object.entries(standalone).flatMap(([name, variants]) =>
    Object.entries(variants).map(
      ([variant, definition]) => [`${name} (${variant})`, definition] as const,
    ),
  ),
];
for (const [method, definition] of sweeps)
  if (typeof definition !== "string")
    it.live(
      `leaves no revision behind and keeps the engine answering wherever ${method} is interrupted`,
      () =>
        Effect.gen(function* () {
          const outcomes = yield* sweep(definition);
          expect({
            deadlocked: pointsWhere(outcomes, ({ deadlocked }) => deadlocked),
            leaked: pointsWhere(outcomes, ({ leaked }) => leaked),
          }).toEqual({ deadlocked: [], leaked: [] });
          expect(outcomes.length).toBeGreaterThan(10);
        }),
      300_000,
    );
