import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { Cause, Effect, Exit, ManagedRuntime } from "effect";
import { localWorker } from "@signature-kit/browser/worker-server";
import type { LocalWorkerOptions } from "@signature-kit/browser/worker-server";
import { expect, it } from "vitest";
import cosignedUrl from "../../../tooling/testing/fixtures/cosign/cosigned.pdf?url";

const fixtureBytes = async (url: string) => new Uint8Array(await (await fetch(url)).arrayBuffer());
const online = {
  mode: "online",
  network: { hosts: ["signature-kit.invalid"], maxFetches: 0 },
} as const;

const validateBoth = (client: LocalClient["Service"], pdf: Uint8Array<ArrayBuffer>) =>
  Effect.gen(function* () {
    const signed = yield* client.openDocument(pdf);
    const invalid = yield* client.openDocument(new TextEncoder().encode("%PDF-1.7\n%%EOF"));
    return {
      signed: yield* Effect.result(client.validatePdf(signed, online)),
      unreadable: yield* client.validatePdf(invalid, { mode: "offline" }),
    };
  });

it("wires online validation only into a worker built with validation.network", async () => {
  const pdf = await fixtureBytes(cosignedUrl);
  await using connected = ManagedRuntime.make(
    localClientLayer(
      () =>
        new Worker(new URL("./validation-network.worker.ts", import.meta.url), { type: "module" }),
    ),
  );
  const networked = await connected.runPromise(Effect.service(LocalClient));
  expect(await connected.runPromise(networked.onlineValidation)).toBe(true);
  const withNetwork = await connected.runPromise(validateBoth(networked, pdf.slice()));
  expect(withNetwork.signed._tag).toBe("Success");
  expect(
    withNetwork.signed._tag === "Success" && withNetwork.signed.success.signatures,
  ).toHaveLength(2);
  expect(withNetwork.unreadable.issues.map(({ code }) => code)).toEqual(["unreadableDocument"]);

  await using isolated = ManagedRuntime.make(
    localClientLayer(
      () => new Worker(new URL("../src/worker.ts", import.meta.url), { type: "module" }),
    ),
  );
  const offline = await isolated.runPromise(Effect.service(LocalClient));
  expect(await isolated.runPromise(offline.onlineValidation)).toBe(false);
  const withoutNetwork = await isolated.runPromise(validateBoth(offline, pdf.slice()));
  expect(withoutNetwork.signed._tag === "Failure" && withoutNetwork.signed.failure).toMatchObject({
    _tag: "ValidationError",
    code: "networkUnavailable",
  });
  expect(withoutNetwork.unreadable.issues.map(({ code }) => code)).toEqual(["unreadableDocument"]);
});

it("rejects worker options outside the schema before the worker boots", async () => {
  const defect = async (options: LocalWorkerOptions) => {
    const exit = await Effect.runPromiseExit(localWorker(options));
    return Exit.isFailure(exit) ? String(Cause.squash(exit.cause)) : "success";
  };
  const legacy = { batchConfig: undefined, validationNetwork: true };
  const nested = { network: {}, allowAll: true };
  expect(await defect(legacy)).toContain("validationNetwork");
  expect(await defect({ validation: nested })).toContain("allowAll");
  expect(await defect({ validation: { network: {} } })).toContain(
    "SignatureKit requires a dedicated worker",
  );
});
