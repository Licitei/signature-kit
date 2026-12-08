import * as NodeServices from "@effect/platform-node/NodeServices";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import { expect, it } from "@effect/vitest";
import { composeFileLayer } from "@signature-kit/engine/wasm/compose";
import { pdfCoreFileLayer } from "@signature-kit/engine/wasm/file";
import { Duration, Effect, Layer, Redacted, Schema } from "effect";
import { readFile } from "node:fs/promises";
import { enabledEnv } from "../../../../tooling/testing/env.ts";
import { verifyIndependently } from "../../../../tooling/testing/verify-pdf.ts";
import {
  A1Sessions,
  Documents,
  localRuntimeLayer,
  webCryptoLayer,
  pdfEngineLayer,
} from "../../src/engine.js";
import { PdfSignatures, pdfSignaturesLayer } from "../../src/pdf-signatures.js";
import { codecsTestLayer } from "../fixtures/codecs.js";

const ITI_SUBMISSION_URL = "https://validar.iti.gov.br/arquivo";

const ItiResponse = Schema.Union([
  Schema.Struct({
    status: Schema.Literal(200),
    body: Schema.Struct({ verifierReport: Schema.Unknown }),
  }),
  Schema.Struct({
    status: Schema.Literal(206),
    body: Schema.Struct({ qtds: Schema.Tuple([Schema.Int, Schema.Int]), json: Schema.Unknown }),
  }),
  Schema.Struct({
    status: Schema.Literal(406),
    body: Schema.Struct({
      errorCode: Schema.Finite,
      hash: Schema.NonEmptyString,
      nome: Schema.NonEmptyString,
    }),
  }),
]);

const layer = pdfSignaturesLayer.pipe(
  Layer.provideMerge(pdfEngineLayer),
  Layer.provideMerge(
    localRuntimeLayer().pipe(Layer.provideMerge(Layer.mergeAll(webCryptoLayer, codecsTestLayer))),
  ),
  Layer.provideMerge(pdfCoreFileLayer.pipe(Layer.provide(NodeServices.layer))),
  Layer.provideMerge(
    composeFileLayer.pipe(Layer.provide([NodeServices.layer, Digest.layerWebCrypto])),
  ),
);
const read = (path: string) =>
  Effect.promise(async () => new Uint8Array(await readFile(new URL(path, import.meta.url))));

const submit = (pdf: Uint8Array) =>
  Effect.gen(function* () {
    const form = new FormData();
    form.append(
      "signature_files[]",
      new File([pdf.slice()], "signature-kit-synthetic.pdf", { type: "application/pdf" }),
    );
    const { status, body } = yield* Effect.promise(async (signal) => {
      const response = await fetch(ITI_SUBMISSION_URL, {
        method: "POST",
        body: form,
        signal,
        headers: {
          Origin: "https://validar.iti.gov.br",
          Referer: "https://validar.iti.gov.br/",
          "User-Agent": "SignatureKit validator check",
        },
      });
      return { status: response.status, body: await response.text() };
    });
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ItiResponse))(
      `{"status":${status},"body":${body}}`,
    );
  }).pipe(Effect.timeout(Duration.seconds(90)));

it.live(
  "submits a synthetic AD-RB signature to validar.iti.gov.br and decodes its verdict",
  () =>
    Effect.gen(function* () {
      if (!(yield* enabledEnv("SIGNATURE_KIT_ITI_VALIDATE"))) {
        return yield* Effect.die(
          "Run `SIGNATURE_KIT_ITI_VALIDATE=1 bun run test:validar-iti`; this suite posts a synthetic PDF to validar.iti.gov.br and needs network access.",
        );
      }
      const documents = yield* Documents;
      const pdf = yield* PdfSignatures;
      const a1 = yield* A1Sessions;
      const session = yield* a1.open({
        pfx: Redacted.make(yield* read("../../../../tooling/testing/fixtures/local/ecpf.p12")),
        password: Redacted.make("changeit"),
      });
      const preparation = yield* pdf.prepare(
        yield* documents.open(
          yield* read("../../../../crates/pdf/tests/fixtures/pdf/helvetica-winansi.pdf"),
        ),
        {
          session,
          field: { kind: "create", name: "Assinatura", page: 0, rect: [32, 28, 252, 98] },
          appearance: { kind: "badge" },
          policy: "icpBrasilAdRbV11",
        },
      );
      const signed = yield* documents.export(
        (yield* pdf.confirm(preparation.preparationId)).signedRevision.handle,
      );
      yield* verifyIndependently(signed, 1);
      const response = yield* submit(signed);
      if (response.status === 406) {
        const digest = yield* Effect.promise(() =>
          crypto.subtle.digest("SHA-256", new Uint8Array(signed)),
        );
        expect(response.body.hash.toLowerCase()).toBe(Hex.encode(new Uint8Array(digest)));
      } else {
        expect([200, 206]).toContain(response.status);
      }
    }).pipe(Effect.provide(layer)),
  180_000,
);
