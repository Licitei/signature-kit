import { defineBrowserCommand } from "@vitest/browser-playwright";
import { Effect, Exit, Scope } from "effect";
import * as Base64 from "effect/encoding/Base64";
import { randomUUID } from "node:crypto";
import { runtimeContractPki } from "../testing/runtime-contract-pki.ts";
import type { RuntimeContractPki } from "../testing/runtime-contract-pki.ts";
import { evidenceHost } from "./ltv-command.ts";

export type EncodedRuntimeContractPki = {
  readonly id: string;
  readonly host: string;
  readonly ocspUrl: string;
  readonly crlUrl: string;
  readonly tsaUrl: string;
  readonly ca: string;
  readonly caSha256: string;
  readonly caNotAfter: string;
  readonly ocspSigner: string;
  readonly ocspSignerCertificate: string;
  readonly tsaCertificate: string;
  readonly revokedSigner: string;
  readonly revokedSignerCertificate: string;
};

declare module "vitest/browser" {
  interface BrowserCommands {
    startRuntimeContractPki: () => Promise<EncodedRuntimeContractPki>;
    runtimeContractPkiRequests: (id: string) => Promise<ReadonlyArray<string>>;
    runtimeContractPkiIdentifyingHeaders: (id: string) => Promise<ReadonlyArray<string>>;
    stopRuntimeContractPki: (id: string) => Promise<void>;
    stopRuntimeContractPkis: () => Promise<void>;
  }
}

type Running = {
  readonly sessionId: string;
  readonly scope: Scope.Closeable;
  readonly pki: RuntimeContractPki;
  readonly detach: () => void;
};

const running = new Map<string, Running>();

const stop = (id: string) =>
  Effect.suspend(() => {
    const entry = running.get(id);
    if (entry === undefined) return Effect.void;
    running.delete(id);
    entry.detach();
    return Scope.close(entry.scope, Exit.void);
  });

const stopSession = (sessionId: string) =>
  Effect.forEach(
    Array.from(running).flatMap(([id, entry]) => (entry.sessionId === sessionId ? [id] : [])),
    stop,
    { discard: true },
  );

const encode = (id: string, pki: RuntimeContractPki): EncodedRuntimeContractPki => ({
  id,
  host: pki.host,
  ocspUrl: pki.ocspUrl,
  crlUrl: pki.crlUrl,
  tsaUrl: pki.tsaUrl,
  ca: Base64.encode(pki.ca),
  caSha256: pki.caSha256,
  caNotAfter: pki.caNotAfter.toISOString(),
  ocspSigner: Base64.encode(pki.ocspSigner),
  ocspSignerCertificate: Base64.encode(pki.ocspSignerCertificate),
  tsaCertificate: Base64.encode(pki.tsaCertificate),
  revokedSigner: Base64.encode(pki.revokedSigner),
  revokedSignerCertificate: Base64.encode(pki.revokedSignerCertificate),
});

export const startRuntimeContractPki = defineBrowserCommand(async ({ page, sessionId }) => {
  const { scope, pki } = await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const pki = yield* runtimeContractPki(evidenceHost).pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      return { scope, pki };
    }),
  );
  const id = randomUUID();
  const ended = () => void Effect.runPromise(stop(id));
  page.once("close", ended);
  page.once("crash", ended);
  running.set(id, {
    sessionId,
    scope,
    pki,
    detach: () => {
      page.off("close", ended);
      page.off("crash", ended);
    },
  });
  return encode(id, pki);
});

export const runtimeContractPkiRequests = defineBrowserCommand((_, id: string) =>
  Promise.resolve(running.get(id)?.pki.requests() ?? []),
);

export const runtimeContractPkiIdentifyingHeaders = defineBrowserCommand((_, id: string) =>
  Promise.resolve(running.get(id)?.pki.identifyingHeaders() ?? []),
);

export const stopRuntimeContractPki = defineBrowserCommand((_, id: string) =>
  Effect.runPromise(stop(id)),
);

export const stopRuntimeContractPkis = defineBrowserCommand(({ sessionId }) =>
  Effect.runPromise(stopSession(sessionId)),
);
