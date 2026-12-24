import { Context, Effect, Layer, Redacted, Ref, Scope, Semaphore } from "effect";
import { Digest, SecureRandom, Signature } from "effect/crypto";
import {
  a1Details,
  a1KeyHash,
  a1PublicProfile,
  a1SessionCertificate,
  ecdsaRawToDer,
  importA1KeyPair,
  openA1Pkcs12,
  proveA1KeyPair,
  validateA1Validity,
} from "./a1-certificate.js";
import type { A1Hash, A1KeyKind, A1SigningKey, A1SigningProfile } from "./a1-certificate.js";
import { makeDetachedSigner } from "./cms/detached.js";
import { A1Keys } from "./engine-internals.js";
import type { SessionCertificate } from "./engine-internals.js";
import { a1Failed, makeObserver, SignatureKitEvents } from "./events.js";
import { isBrowserMainThread } from "./main-thread.js";
import { LocalError } from "./rpc-signing.js";
import type { A1SessionInfo } from "./rpc-signing.js";
import type { A1Details, A1OpenInput, A1SessionBinding } from "./rpc.js";
import { withRollback } from "./rpc-ownership.js";
import * as Traced from "./tracing.js";
import { Codecs } from "./wasm/codecs.js";

export class A1Sessions extends Context.Service<
  A1Sessions,
  {
    readonly open: (
      input: A1OpenInput,
      rollback?: Scope.Scope,
    ) => Effect.Effect<A1SessionInfo, LocalError>;
    readonly close: (generation?: number) => Effect.Effect<void, LocalError>;
    readonly validate: (session: A1SessionBinding) => Effect.Effect<void, LocalError>;
    readonly details: (session: A1SessionBinding) => Effect.Effect<A1Details, LocalError>;
  }
>()("@signature-kit/engine/A1Sessions") {}

type ActiveSession = SessionCertificate & {
  readonly id: string;
  readonly keyKind: A1KeyKind;
  readonly signingKey: A1SigningKey;
};

type SessionState = {
  readonly generation: number;
  readonly opened: number;
  readonly superseded: number;
  readonly active?: ActiveSession;
};

export const a1SessionsLayer = (hash: A1Hash) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const random = yield* SecureRandom.SecureRandom;
      const signature = yield* Signature.Signature;
      const digest = yield* Digest.Digest;
      const codecs = yield* Codecs;
      const { observe } = makeObserver(yield* SignatureKitEvents);
      const state = yield* Ref.make<SessionState | undefined>({
        generation: 0,
        opened: 0,
        superseded: 0,
      });
      const forget = (ended: SessionState | undefined) =>
        ended?.active === undefined ? Effect.void : Ref.set(ended.active.committed, undefined);
      yield* Effect.addFinalizer(() => Effect.flatMap(Ref.getAndSet(state, undefined), forget));
      const begin = Ref.modify(state, (current) => {
        if (current === undefined) return [undefined, current];
        const opened = current.opened + 1;
        return [opened, { ...current, opened }];
      }).pipe(
        Effect.filterOrFail(
          (attempt) => attempt !== undefined,
          () => new LocalError({ code: "runtimeClosed" }),
        ),
      );
      const end = (expected?: number) =>
        Effect.gen(function* () {
          const [open, ended] = yield* Ref.modify(
            state,
            (
              current,
            ): readonly [
              readonly [open: boolean, ended?: SessionState],
              SessionState | undefined,
            ] => {
              if (current === undefined) return [[false], current];
              if (expected !== undefined && expected !== current.generation)
                return [[true], current];
              return [
                [true, current],
                {
                  generation: current.generation + 1,
                  opened: current.opened,
                  superseded: expected === undefined ? current.opened : current.superseded,
                },
              ];
            },
          );
          yield* forget(ended);
          if (!open) return yield* new LocalError({ code: "runtimeClosed" });
        }).pipe(Effect.uninterruptible);
      const install = Effect.fnUntraced(function* (attempt: number, active: ActiveSession) {
        const [installed, replaced] = yield* Ref.modify(
          state,
          (
            current,
          ): readonly [
            readonly [installed: number | LocalError, replaced?: SessionState],
            SessionState | undefined,
          ] => {
            if (current === undefined)
              return [[new LocalError({ code: "runtimeClosed" })], current];
            if (attempt <= current.superseded)
              return [[new LocalError({ code: "staleGeneration" })], current];
            const generation = current.generation + 1;
            return [
              [generation, current],
              { generation, opened: current.opened, superseded: attempt, active },
            ];
          },
        );
        yield* forget(replaced);
        return typeof installed === "number" ? installed : yield* installed;
      });
      const activeSession = Effect.fnUntraced(function* (sessionId: string, generation: number) {
        const current = yield* Ref.get(state);
        if (current === undefined) return yield* new LocalError({ code: "runtimeClosed" });
        if (generation !== current.generation)
          return yield* new LocalError({ code: "staleGeneration" });
        if (current.active?.id !== sessionId)
          return yield* new LocalError({ code: "sessionClosed" });
        return current.active;
      });

      const activate = Effect.fnUntraced(function* (session: {
        readonly sessionId: string;
        readonly keyKind: A1KeyKind;
        readonly signingKey: A1SigningKey;
        readonly hash: A1Hash;
        readonly profile: A1SigningProfile;
        readonly certificateDer: Uint8Array;
        readonly chainDer: readonly Uint8Array[];
        readonly signatureBytes: number;
      }) {
        const signer = yield* makeDetachedSigner(
          {
            certificateDer: session.certificateDer,
            chainDer: session.chainDer,
            hashAlgorithm: session.hash,
          },
          signature,
          codecs,
        ).pipe(
          Effect.mapError(
            (error) =>
              new LocalError({
                code: "signFailed",
                ...(error._tag === "CmsError" ? { cmsCode: error.code } : { pdfCode: error.code }),
              }),
          ),
        );
        return {
          id: session.sessionId,
          cms: Effect.succeed(signer),
          keyKind: session.keyKind,
          signingKey: session.signingKey,
          hash: session.hash,
          profile: session.profile,
          certificateDer: session.certificateDer,
          chainDer: session.chainDer,
          signatureBytes: session.signatureBytes,
          committed: yield* Ref.make<WeakMap<object, Uint8Array> | undefined>(new WeakMap()),
        } satisfies ActiveSession;
      });

      const exclusive = yield* Semaphore.make(1);
      const openWith = Effect.fn(
        function* ({ pfx, password, validateValidity }: A1OpenInput, rollback: Scope.Scope) {
          if (isBrowserMainThread()) return yield* new LocalError({ code: "operationUnavailable" });
          const attempt = yield* begin;
          const owned = new Uint8Array(Redacted.value(pfx));

          const { certificate, chain, profile, keyKind, sessionHash, imported, signatureBytes } =
            yield* openA1Pkcs12(owned, password, codecs, ({ certificate, chain, privateKey }) =>
              Effect.gen(function* () {
                const { profile, keyKind, publicKeyDer } = yield* a1SessionCertificate(
                  certificate,
                  digest,
                  codecs,
                );
                if (validateValidity === true) yield* validateA1Validity(profile);
                const sessionHash = a1KeyHash(keyKind, hash);
                const pair = yield* importA1KeyPair(privateKey, sessionHash, keyKind, publicKeyDer);
                yield* proveA1KeyPair(signature, pair, certificate);
                const imported = pair.privateKey;
                const signatureBytes =
                  imported.algorithm._tag === "RsaPkcs1v15"
                    ? Math.ceil(imported.algorithm.modulusLength / 8)
                    : imported.algorithm.namedCurve === "P-256"
                      ? 72
                      : 104;
                return {
                  certificate,
                  chain,
                  profile,
                  keyKind,
                  sessionHash,
                  imported,
                  signatureBytes,
                };
              }),
            );
          const sessionId = yield* random.uuidV4();
          const active = yield* activate({
            sessionId,
            signingKey: imported,
            keyKind,
            hash: sessionHash,
            profile,
            certificateDer: certificate,
            chainDer: chain,
            signatureBytes,
          });

          const generation = yield* install(attempt, active).pipe(
            Effect.tap((installed) =>
              Scope.addFinalizer(rollback, end(installed).pipe(Effect.ignore)),
            ),
            Effect.uninterruptible,
          );
          yield* Effect.annotateCurrentSpan("holderKind", profile.holderKind);
          return { sessionId, generation, profile: a1PublicProfile(profile) };
        },
        (effect) =>
          observe(
            "a1.open",
            effect,
            ({ profile }) => ({ type: "a1.opened", holderKind: profile.holderKind }),
            a1Failed,
          ),
        Traced.withSpan("local.a1.open"),
      );
      const sessions = A1Sessions.of({
        open: (input, rollback) => withRollback(rollback, (owned) => openWith(input, owned)),
        close: (generation) => end(generation).pipe(Traced.withSpan("local.a1.close")),
        validate: ({ sessionId, generation }) =>
          activeSession(sessionId, generation).pipe(Effect.asVoid),
        details: ({ sessionId, generation }) =>
          Effect.map(activeSession(sessionId, generation), ({ profile }) => a1Details(profile)),
      });
      const keys = A1Keys.of({
        exclusive: (effect) => exclusive.withPermit(effect),
        certificate: Effect.fn(function* ({ sessionId, generation }) {
          const { certificateDer, chainDer, profile, signatureBytes, hash, cms, committed } =
            yield* activeSession(sessionId, generation);
          return {
            certificateDer: new Uint8Array(certificateDer),
            chainDer: chainDer.map((der) => new Uint8Array(der)),
            profile: {
              ...profile,
              notBefore: new Date(profile.notBefore),
              notAfter: new Date(profile.notAfter),
            },
            signatureBytes,
            hash,
            cms,
            committed,
          };
        }),
        sign: Effect.fn(function* (sessionId, generation, data) {
          yield* Effect.annotateCurrentSpan("byteLength", data.byteLength);
          const active = yield* activeSession(sessionId, generation);
          const signed = yield* signature
            .sign(active.signingKey, data)
            .pipe(Effect.mapError(() => new LocalError({ code: "signFailed" })));
          yield* activeSession(sessionId, generation);
          return active.keyKind.kind === "ecdsa"
            ? yield* ecdsaRawToDer(signed)
            : new Uint8Array(signed);
        }, Traced.withSpan("local.a1.sign")),
      });
      return Context.make(A1Sessions, sessions).pipe(Context.add(A1Keys, keys));
    }),
  );
