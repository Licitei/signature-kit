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
    stopRuntimeContractPki: (id: string) => Promise<void>;
  }
}

const running = new Map<
  string,
  { readonly scope: Scope.Closeable; readonly pki: RuntimeContractPki }
>();

export const startRuntimeContractPki = defineBrowserCommand(() =>
  Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const pki = yield* runtimeContractPki(evidenceHost).pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      const id = randomUUID();
      running.set(id, { scope, pki });
      return {
        id,
        host: pki.host,
        ocspUrl: pki.ocspUrl,
        crlUrl: pki.crlUrl,
        tsaUrl: pki.tsaUrl,
        ca: Base64.encode(pki.ca),
        ocspSigner: Base64.encode(pki.ocspSigner),
        ocspSignerCertificate: Base64.encode(pki.ocspSignerCertificate),
        tsaCertificate: Base64.encode(pki.tsaCertificate),
        revokedSigner: Base64.encode(pki.revokedSigner),
        revokedSignerCertificate: Base64.encode(pki.revokedSignerCertificate),
      };
    }),
  ),
);

export const runtimeContractPkiRequests = defineBrowserCommand((_, id: string) =>
  Promise.resolve(running.get(id)?.pki.requests() ?? []),
);

export const stopRuntimeContractPki = defineBrowserCommand((_, id: string) =>
  Effect.runPromise(
    Effect.suspend(() => {
      const entry = running.get(id);
      running.delete(id);
      return entry === undefined ? Effect.void : Scope.close(entry.scope, Exit.void);
    }),
  ),
);
