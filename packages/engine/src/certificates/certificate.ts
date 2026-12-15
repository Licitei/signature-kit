import { Effect } from "effect";
import type { CodecsService } from "../wasm/codecs.js";
import * as Traced from "../tracing.js";

export const parseX509 = Effect.fn(function* (der: Uint8Array, codecs: CodecsService) {
  yield* Effect.annotateCurrentSpan("signature_kit.certificate.bytes", der.byteLength);
  const certificate = yield* codecs.certificate(der);
  return {
    serialNumber: certificate.serialNumber,
    subject: certificate.subject,
    issuer: {
      commonName: certificate.issuer.commonName,
      organization: certificate.issuer.organization,
      country: certificate.issuer.country,
      raw: certificate.issuer.raw,
    },
    validity: { notBefore: certificate.notBefore, notAfter: certificate.notAfter },
    subjectAltName: certificate.subjectAltName,
    publicKeyDer: certificate.publicKeyDer,
  };
}, Traced.withSpan("certificates.parseX509"));
