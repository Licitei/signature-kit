import { observe, a1Failed } from "./events.js";
import { Effect } from "effect";
import type { Redacted } from "effect";
import { Digest, KeyFormat, Signature } from "effect/crypto";
import {
  a1KeyHash,
  a1Profile,
  a1SessionCertificate,
  importA1PrivateKey,
  openA1Pkcs12,
  validateA1Validity,
} from "./a1-certificate.js";
import { HashAlgorithmSchema } from "./crypto/config.js";
import { isBrowserMainThread } from "./main-thread.js";
import { LocalError } from "./rpc-signing.js";
import { Codecs } from "./wasm/codecs.js";
import * as Traced from "./tracing.js";

export const RawA1Hash = HashAlgorithmSchema;
export type RawA1Hash = typeof RawA1Hash.Type;

export type RawA1Bundle = {
  readonly certificateDer: Uint8Array;
  readonly privateKeyPkcs8Der: Uint8Array;
  readonly chainDer?: readonly Uint8Array[];
  readonly hashes?: readonly RawA1Hash[];
};

const importFailed = () => new LocalError({ code: "keyImportFailed" });
const signFailed = () => new LocalError({ code: "signFailed" });
const workerOnly = Effect.suspend(() =>
  isBrowserMainThread()
    ? Effect.fail(new LocalError({ code: "operationUnavailable" }))
    : Effect.void,
);

const openSigner = /*#__PURE__*/ Effect.fnUntraced(function* (
  certificateDer: Uint8Array,
  chainDer: readonly Uint8Array[],
  pkcs8: Uint8Array<ArrayBuffer>,
  hashes: readonly RawA1Hash[] | undefined,
) {
  const codecs = yield* Codecs;
  const digest = yield* Digest.Digest;
  const signature = yield* Signature.Signature;
  const { profile, keyKind, publicKeyDer } = yield* a1SessionCertificate(
    certificateDer,
    digest,
    codecs,
  );
  const allowed: readonly RawA1Hash[] =
    keyKind.kind === "rsa" ? RawA1Hash.literals : [a1KeyHash(keyKind, "sha256")];
  const selected = Array.from(new Set(hashes ?? allowed));
  if (selected.length === 0 || selected.some((hash) => !allowed.includes(hash)))
    return yield* importFailed();
  const keys = yield* Effect.forEach(
    selected,
    Effect.fnUntraced(function* (hash) {
      const privateKey = yield* importA1PrivateKey(pkcs8, hash, keyKind);
      const publicKey = yield* KeyFormat.decodePublic(
        KeyFormat.spki,
        privateKey.algorithm,
        publicKeyDer,
      ).pipe(Effect.mapError(importFailed));
      return { hash, privateKey, publicKey };
    }),
  );
  const first = keys[0];
  if (first === undefined) return yield* importFailed();
  const proof = yield* signature
    .sign(first.privateKey, certificateDer)
    .pipe(Effect.mapError(importFailed));
  if (
    !(yield* signature
      .verify(first.publicKey, proof, certificateDer)
      .pipe(Effect.mapError(importFailed)))
  )
    return yield* importFailed();
  return {
    certificateDer,
    chainDer,
    profile,
    keyKind,
    sign: (content: Uint8Array, hash: RawA1Hash) => {
      const pair = keys.find((key) => key.hash === hash);
      return pair === undefined
        ? Effect.fail(signFailed())
        : signature.sign(pair.privateKey, content).pipe(Effect.mapError(signFailed));
    },
    verify: (content: Uint8Array, signed: Uint8Array, hash: RawA1Hash) => {
      const pair = keys.find((key) => key.hash === hash);
      return pair === undefined
        ? Effect.fail(signFailed())
        : signature.verify(pair.publicKey, signed, content).pipe(Effect.mapError(signFailed));
    },
  };
});

export type RawA1Signer = Effect.Success<ReturnType<typeof openSigner>>;

export const openA1RawSignerFromBundle = (bundle: RawA1Bundle) =>
  Effect.andThen(
    workerOnly,
    Effect.uninterruptibleMask((restore) => {
      const certificate = new Uint8Array(bundle.certificateDer);
      const chain = bundle.chainDer?.map((der) => new Uint8Array(der)) ?? [];
      const owned = new Uint8Array(bundle.privateKeyPkcs8Der);
      return restore(openSigner(certificate, chain, owned, bundle.hashes)).pipe(
        Effect.ensuring(Effect.sync(() => owned.fill(0))),
      );
    }),
  );

export const openA1RawSigner = /*#__PURE__*/ Effect.fnUntraced(function* ({
  pfx,
  password,
  hashes,
}: {
  readonly pfx: Uint8Array;
  readonly password: Redacted.Redacted<string>;
  readonly hashes?: readonly RawA1Hash[];
}) {
  yield* workerOnly;
  const codecs = yield* Codecs;
  return yield* openA1Pkcs12(
    new Uint8Array(pfx),
    password,
    codecs,
    ({ certificate, chain, privateKey }) => openSigner(certificate, chain, privateKey, hashes),
  );
});

export { a1Details } from "./a1-certificate.js";

export const readA1Certificate = /*#__PURE__*/ Effect.fn(
  function* ({
    pfx,
    password,
    validateValidity,
  }: {
    readonly pfx: Uint8Array;
    readonly validateValidity?: boolean | undefined;
    readonly password: Redacted.Redacted<string>;
  }) {
    yield* workerOnly;
    const codecs = yield* Codecs;
    const digest = yield* Digest.Digest;
    const { certificate, chain } = yield* openA1Pkcs12(
      new Uint8Array(pfx),
      password,
      codecs,
      Effect.succeed,
    );
    const profile = yield* a1Profile(certificate, digest, codecs);
    if (validateValidity === true) yield* validateA1Validity(profile);
    return {
      profile,
      certificateDer: certificate,
      chainDer: chain,
    };
  },
  (effect, _input) =>
    observe(
      "a1.read",
      effect,
      ({ profile }) => ({ type: "a1.opened", holderKind: profile.holderKind }),
      a1Failed,
    ),
  Traced.withSpan("a1.readCertificate"),
);
