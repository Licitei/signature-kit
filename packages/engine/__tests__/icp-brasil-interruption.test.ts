import { expect, it } from "@effect/vitest";
import { A1Sessions, Documents } from "@signature-kit/engine/engine";
import { signIcpBrasilPdf } from "@signature-kit/engine/icp-brasil";
import type { Handle } from "@signature-kit/engine/rpc-signing";
import { Duration, Effect, Fiber, Redacted, Schedule } from "effect";
import {
  localEvidenceServers,
  validationFixture,
} from "../../../tooling/testing/evidence-servers.js";
import { localHttpServer } from "../../../tooling/testing/local-http.js";
import type { LocalResponse } from "../../../tooling/testing/local-http.js";
import { signingLayer, sourcePdf } from "./fixtures/pdf-signing.js";

const options = {
  field: { kind: "existing", name: "Contratante" },
  appearance: { kind: "visible" },
} as const;

const stalled = (forward: number, target: string) =>
  Effect.gen(function* () {
    const seen = { count: 0 };
    const server = yield* localHttpServer(async (request): Promise<LocalResponse> => {
      seen.count += 1;
      if (seen.count > forward) return new Promise<LocalResponse>(() => undefined);
      const response = await fetch(target, {
        method: request.method,
        headers: { "content-type": request.headers["content-type"] ?? "" },
        body: new Uint8Array(request.bodyBytes),
      });
      return {
        status: response.status,
        headers: { "content-type": response.headers.get("content-type") ?? "" },
        body: new Uint8Array(await response.arrayBuffer()),
      };
    });
    return { url: server.baseUrl, stalledRequest: () => seen.count > forward };
  });

const waitFor = (ready: () => boolean) =>
  Effect.suspend(() => (ready() ? Effect.void : Effect.fail("pending" as const))).pipe(
    Effect.retry(Schedule.spaced("10 millis")),
  );

it.live.each(["AD-RV", "AD-RA"] as const)(
  "releases every generated %s revision when signing is interrupted on the network",
  (policy) =>
    Effect.scoped(
      Effect.gen(function* () {
        const servers = yield* localEvidenceServers;
        const ca = yield* validationFixture("ca.der");
        const documents = yield* Documents;
        const released: Handle[] = [];
        yield* documents.onRelease((handle) => Effect.sync(() => released.push(handle)));
        const session = yield* (yield* A1Sessions).open({
          pfx: Redacted.make(yield* validationFixture("signer.p12")),
          password: Redacted.make("changeit"),
        });
        const source = yield* documents.open(yield* sourcePdf);
        const ocsp =
          policy === "AD-RV"
            ? yield* stalled(0, servers.ocspUrl)
            : { url: servers.ocspUrl, stalledRequest: () => false };
        const tsa =
          policy === "AD-RA"
            ? yield* stalled(1, servers.tsaUrl)
            : { url: servers.tsaUrl, stalledRequest: () => false };
        const fiber = yield* signIcpBrasilPdf(source, {
          session,
          ...options,
          policy,
          timestamp: { tsaUrl: tsa.url, trustedRoots: [ca], timeoutMillis: 60_000 },
          validation: { trustedRoots: [ca], ocspUrl: ocsp.url, timeout: Duration.seconds(60) },
        }).pipe(Effect.forkChild);
        yield* waitFor(() => ocsp.stalledRequest() || tsa.stalledRequest());
        yield* Fiber.interrupt(fiber);
        expect(new Set(released).size).toBe(policy === "AD-RV" ? 2 : 3);
        expect(released).not.toContain(source.handle);
        yield* documents.validate(source);
        for (const handle of released) {
          expect(yield* Effect.flip(documents.export(handle))).toMatchObject({
            code: "unknownHandle",
          });
        }
      }).pipe(Effect.provide(signingLayer)),
    ),
  60_000,
);

it.live("keeps only the returned revision after a completed AD-RB signature", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const documents = yield* Documents;
      const released: Handle[] = [];
      yield* documents.onRelease((handle) => Effect.sync(() => released.push(handle)));
      const session = yield* (yield* A1Sessions).open({
        pfx: Redacted.make(yield* validationFixture("signer.p12")),
        password: Redacted.make("changeit"),
      });
      const source = yield* documents.open(yield* sourcePdf);
      const signed = yield* signIcpBrasilPdf(source, { session, ...options, policy: "AD-RB" });
      expect(released).toHaveLength(1);
      expect(released).not.toContain(signed.handle);
      yield* documents.validate(signed);
    }).pipe(Effect.provide(signingLayer)),
  ),
);

it.live("rejects malformed ICP-Brasil options before preparing a revision", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const documents = yield* Documents;
      const released: Handle[] = [];
      yield* documents.onRelease((handle) => Effect.sync(() => released.push(handle)));
      const session = yield* (yield* A1Sessions).open({
        pfx: Redacted.make(yield* validationFixture("signer.p12")),
        password: Redacted.make("changeit"),
      });
      const source = yield* documents.open(yield* sourcePdf);
      const failure = yield* Effect.flip(
        signIcpBrasilPdf(source, {
          session,
          ...options,
          policy: "AD-RT",
          timestamp: { tsaUrl: "", trustedRoots: [yield* validationFixture("ca.der")] },
        }),
      );
      expect(failure).toMatchObject({
        _tag: "LocalError",
        code: "validationDataFailed",
        detail: "IcpBrasilPdfOptions",
      });
      expect(failure.message).toBe("The PDF validation data could not be appended.");
      expect(released).toHaveLength(0);
    }).pipe(Effect.provide(signingLayer)),
  ),
);
