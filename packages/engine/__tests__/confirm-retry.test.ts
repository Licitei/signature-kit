import { expect, it } from "@effect/vitest";
import { openA1RawSigner } from "@signature-kit/engine/a1-raw";
import type { ExternalSigner } from "@signature-kit/engine/cades";
import { A1Sessions, Documents } from "@signature-kit/engine/engine";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import type { PdfSigningOptions } from "@signature-kit/engine/pdf-signatures";
import type { PdfCoreError } from "@signature-kit/engine/wasm/config";
import { Deferred, Effect, Exit, Fiber, Option, Redacted, Ref } from "effect";
import { validationFixture } from "../../../tooling/testing/evidence-servers.js";
import { inProcessEvidenceServers } from "./fixtures/evidence.js";
import { interruptAtYield } from "../../../tooling/testing/interrupt-at-yield.js";
import { localHttpServer } from "../../../tooling/testing/local-http.js";
import type { LocalResponse } from "../../../tooling/testing/local-http.js";
import { ecPfx } from "./fixtures/ec-pfx.js";
import { A1Keys } from "../src/engine-internals.js";
import {
  countedRuntime,
  pointsWhere,
  repositoryFile,
  sweepPoints,
} from "./fixtures/interruption.js";
import type { Outcome } from "./fixtures/interruption.js";

const policies = ["cades", "icpBrasilAdRbV11", "AD-RB", "AD-RT", "AD-RV", "AD-RA"] as const;
type Policy = (typeof policies)[number];
const password = Redacted.make("changeit");
const signers = {
  A1: validationFixture("signer.p12"),
  "external RSA": validationFixture("signer.p12"),
  "external ECDSA": ecPfx("prime256v1"),
};
type SignerKind = keyof typeof signers;
type SigningError = Effect.Error<
  ReturnType<PdfSignatures["Service"]["prepare" | "confirm"]> | ReturnType<typeof openA1RawSigner>
>;

type Settled = Outcome & {
  readonly signed: number;
  readonly retry: "signed" | "reused the signature" | "prepare again";
};

const sweep = (policy: Policy, kind: SignerKind) =>
  sweepPoints<Settled, SigningError | PdfCoreError, never>((collect) => {
    const { state, layer, liveSince } = countedRuntime();
    return Effect.gen(function* () {
      const documents = yield* Documents;
      const pdf = yield* PdfSignatures;
      const source = yield* documents.open(
        yield* repositoryFile("tooling/testing/fixtures/cosign/sent.pdf"),
      );
      const { tsaUrl } = yield* inProcessEvidenceServers;
      const pfx = yield* signers[kind];
      const called = { count: 0 };
      const key =
        kind === "A1"
          ? { session: yield* (yield* A1Sessions).open({ pfx: Redacted.make(pfx), password }) }
          : {
              signer: yield* Effect.map(
                openA1RawSigner({ pfx, password }),
                (raw): ExternalSigner => ({
                  certificateDer: raw.certificateDer,
                  chainDer: raw.chainDer,
                  sign: (attributes, hash) =>
                    Effect.flatMap(raw.sign(attributes, hash), (signature) =>
                      Effect.sync(() => {
                        called.count += 1;
                        return signature;
                      }),
                    ),
                }),
              ),
            };
      const signatures = () => (kind === "A1" ? state.signatures : called.count);
      const input = {
        ...key,
        field: { kind: "existing", name: "Contratante" },
        appearance: { kind: "visible" },
      } as const;
      const options: PdfSigningOptions =
        policy === "AD-RT" || policy === "AD-RV" || policy === "AD-RA"
          ? {
              ...input,
              policy,
              timestamp: { tsaUrl, trustedRoots: [yield* validationFixture("ca.der")] },
            }
          : { ...input, policy };
      const at = (point: number) =>
        Effect.gen(function* () {
          const from = state.issued;
          const { preparationId, previewRevision } = yield* pdf.prepare(source, options);
          const before = signatures();
          const { exit } = yield* interruptAtYield(pdf.confirm(preparationId), point);
          if (Exit.isFailure(exit) && !Exit.hasInterrupts(exit))
            return yield* Effect.failCause(exit.cause);
          const signedFirst = signatures() - before;
          const aliveFirst = yield* liveSince(from);
          const retry = yield* pdf.confirm(preparationId).pipe(
            Effect.catchIf(
              (error) => error._tag === "LocalError" && error.code === "preparationUnknown",
              () => Effect.succeed(undefined),
            ),
          );
          const signed = signatures() - before;
          const alive = yield* liveSince(from);
          const expected = [
            previewRevision.handle,
            ...(retry === undefined ? [] : [retry.signedRevision.handle]),
          ];
          yield* pdf.release(preparationId);
          yield* Effect.forEach(expected, (handle) => documents.release(handle), { discard: true });
          const settled: Settled = {
            deadlocked: false,
            interrupted: Exit.isFailure(exit),
            leaked:
              (Exit.isFailure(exit) &&
                aliveFirst.some((handle) => handle !== previewRevision.handle)) ||
              alive.some((handle) => !expected.includes(handle)) ||
              (yield* liveSince(from)).length > 0,
            signed,
            retry:
              retry === undefined
                ? "prepare again"
                : signedFirst === 0
                  ? "signed"
                  : "reused the signature",
          };
          return settled;
        }).pipe(
          Effect.timeoutOption("10 seconds"),
          Effect.map(
            Option.getOrElse((): Settled => ({
              deadlocked: true,
              interrupted: true,
              leaked: false,
              signed: 1,
              retry: "prepare again",
            })),
          ),
        );
      return yield* collect(at);
    }).pipe(Effect.scoped, Effect.provide(layer, { local: true }));
  });

const timestamped: ReadonlyArray<Policy> = ["AD-RT", "AD-RV", "AD-RA"];
const variants = policies.flatMap((policy) =>
  (["A1", "external RSA", "external ECDSA"] as const).map((kind) => ({ policy, kind })),
);

it.live.each(variants)(
  "signs a $policy preparation with $kind once wherever confirm is interrupted and retried",
  ({ policy, kind }) =>
    Effect.gen(function* () {
      const outcomes = yield* sweep(policy, kind);
      expect({
        deadlocked: pointsWhere(outcomes, ({ deadlocked }) => deadlocked),
        leaked: pointsWhere(outcomes, ({ leaked }) => leaked),
        signedOtherThanOnce: pointsWhere(outcomes, ({ signed }) => signed !== 1),
      }).toEqual({ deadlocked: [], leaked: [], signedOtherThanOnce: [] });
      expect(
        new Set(outcomes.flatMap(({ interrupted, retry }) => (interrupted ? [retry] : []))),
      ).toEqual(
        new Set([
          "signed",
          ...(timestamped.includes(policy) ? ["reused the signature"] : []),
          "prepare again",
        ]),
      );
    }),
  300_000,
);

const approvalDocument = Effect.gen(function* () {
  const source = yield* (yield* Documents).open(
    yield* repositoryFile("tooling/testing/fixtures/cosign/sent.pdf"),
  );
  const raw = yield* openA1RawSigner({ pfx: yield* validationFixture("signer.p12"), password });
  return { source, raw };
});
const visible = {
  field: { kind: "existing", name: "Contratante" },
  appearance: { kind: "visible" },
} as const;

it.live("asks a provider interrupted in the middle of a signature again with the same digest", () =>
  Effect.gen(function* () {
    const pdf = yield* PdfSignatures;
    const { source, raw } = yield* approvalDocument;
    const started = yield* Deferred.make<void>();
    const requests: Array<{ attributes: Uint8Array; digest: Uint8Array }> = [];
    const signer: ExternalSigner = {
      ...raw,
      sign: (attributes, hash, digest) =>
        Effect.suspend(() => {
          requests.push({ attributes: attributes.slice(), digest });
          return requests.length === 1
            ? Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
            : raw.sign(attributes, hash);
        }),
    };
    const { preparationId } = yield* pdf.prepare(source, { ...visible, policy: "AD-RB", signer });
    const waiting = yield* Effect.forkScoped(pdf.confirm(preparationId));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(waiting);
    const receipt = yield* pdf.confirm(preparationId);
    expect(yield* pdf.confirm(preparationId)).toEqual(receipt);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
  }).pipe(Effect.scoped, Effect.provide(countedRuntime().layer)),
);

it.live("keeps the signature when the timestamp request fails and the caller retries", () =>
  Effect.gen(function* () {
    const pdf = yield* PdfSignatures;
    const { source, raw } = yield* approvalDocument;
    const { tsaUrl } = yield* inProcessEvidenceServers;
    const online = { value: false };
    const tsa = yield* localHttpServer(async (request): Promise<LocalResponse> => {
      if (!online.value) return { status: 503, body: new Uint8Array() };
      const response = await fetch(tsaUrl, {
        method: "POST",
        headers: { "content-type": request.headers["content-type"] ?? "" },
        body: new Uint8Array(request.bodyBytes),
      });
      return {
        status: response.status,
        headers: { "content-type": response.headers.get("content-type") ?? "" },
        body: new Uint8Array(await response.arrayBuffer()),
      };
    });
    const calls = { count: 0 };
    const signer: ExternalSigner = {
      ...raw,
      sign: (attributes, hash) =>
        Effect.suspend(() => {
          calls.count += 1;
          return raw.sign(attributes, hash);
        }),
    };
    const { preparationId } = yield* pdf.prepare(source, {
      ...visible,
      policy: "AD-RT",
      signer,
      timestamp: { tsaUrl: tsa.baseUrl, trustedRoots: [yield* validationFixture("ca.der")] },
    });
    expect(yield* Effect.flip(pdf.confirm(preparationId))).toMatchObject({ _tag: "LocalError" });
    online.value = true;
    const receipt = yield* pdf.confirm(preparationId);
    expect(receipt.preparationId).toBe(preparationId);
    expect(calls.count).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(countedRuntime().layer)),
);

const openSession = Effect.gen(function* () {
  const sessions = yield* A1Sessions;
  const pfx = Redacted.make(yield* validationFixture("signer.p12"));
  return yield* sessions.open({ pfx, password });
});
const timestampedWith = (tsaUrl: string) =>
  Effect.map(validationFixture("ca.der"), (root) => ({
    ...visible,
    policy: "AD-RT" as const,
    timestamp: { tsaUrl, trustedRoots: [root] as const },
  }));

it.live.each([
  ["closed", (generation: number) => A1Sessions.use((a1) => a1.close(generation))],
  ["replaced", () => Effect.asVoid(openSession)],
] as const)("drops the signatures kept for retries when the A1 session is %s", ([, end]) =>
  Effect.gen(function* () {
    const pdf = yield* PdfSignatures;
    const keys = yield* A1Keys;
    const { source } = yield* approvalDocument;
    const tsa = yield* localHttpServer(async () => ({ status: 503 }));
    const options = yield* timestampedWith(tsa.baseUrl);
    const session = yield* openSession;
    const preparations = yield* Effect.forEach([1, 2, 3], () =>
      pdf.prepare(source, { ...options, session }),
    );
    for (const { preparationId } of preparations)
      expect(yield* Effect.flip(pdf.confirm(preparationId))).toMatchObject({
        cmsCode: "cms.TIMESTAMP_ERROR",
      });
    const { committed } = yield* keys.certificate(session);
    expect(yield* Ref.get(committed)).toBeDefined();
    yield* end(session.generation);
    expect(yield* Ref.get(committed)).toBeUndefined();
    for (const { preparationId } of preparations)
      expect(yield* Effect.flip(pdf.confirm(preparationId))).toMatchObject({
        code: "staleGeneration",
      });
  }).pipe(Effect.scoped, Effect.provide(countedRuntime().layer)),
);

it.live("keeps no signature when the A1 session closes while a confirm is finishing", () =>
  Effect.gen(function* () {
    const pdf = yield* PdfSignatures;
    const keys = yield* A1Keys;
    const { source } = yield* approvalDocument;
    const { tsaUrl } = yield* inProcessEvidenceServers;
    const requested = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const tsa = yield* localHttpServer(async (request): Promise<LocalResponse> => {
      requested.resolve();
      await answer.promise;
      const response = await fetch(tsaUrl, {
        method: "POST",
        body: new Uint8Array(request.bodyBytes),
      });
      return {
        status: response.status,
        headers: { "content-type": response.headers.get("content-type") ?? "" },
        body: new Uint8Array(await response.arrayBuffer()),
      };
    });
    const options = yield* timestampedWith(tsa.baseUrl);
    const session = yield* openSession;
    const { committed } = yield* keys.certificate(session);
    const { preparationId } = yield* pdf.prepare(source, { ...options, session });
    const confirming = yield* Effect.forkScoped(pdf.confirm(preparationId));
    yield* Effect.promise(() => requested.promise);
    yield* A1Sessions.use((a1) => a1.close(session.generation));
    answer.resolve();
    expect(yield* Effect.flip(Fiber.join(confirming))).toMatchObject({ code: "staleGeneration" });
    expect(yield* Ref.get(committed)).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(countedRuntime().layer)),
);

it.live("refuses an external signature that does not fit or does not match the certificate", () =>
  Effect.gen(function* () {
    const pdf = yield* PdfSignatures;
    const { source, raw } = yield* approvalDocument;
    const calls = { count: 0 };
    const answers = [new Uint8Array(128), new Uint8Array(256)];
    const signer: ExternalSigner = {
      ...raw,
      sign: (attributes, hash) =>
        Effect.suspend(() => {
          const answer = answers[calls.count];
          calls.count += 1;
          return answer === undefined ? raw.sign(attributes, hash) : Effect.succeed(answer);
        }),
    };
    const { preparationId } = yield* pdf.prepare(source, { ...visible, policy: "AD-RB", signer });
    expect(yield* Effect.flip(pdf.confirm(preparationId))).toMatchObject({
      code: "signFailed",
      cmsCode: "cms.SIGN_ERROR",
    });
    expect(yield* Effect.flip(pdf.confirm(preparationId))).toMatchObject({
      code: "selfVerificationFailed",
    });
    expect((yield* pdf.confirm(preparationId)).preparationId).toBe(preparationId);
    expect(calls.count).toBe(3);
  }).pipe(Effect.scoped, Effect.provide(countedRuntime().layer)),
);
