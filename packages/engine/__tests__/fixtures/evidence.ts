import { DateTime, Effect } from "effect";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";
import { validationFixture } from "../../../../tooling/testing/evidence-servers.js";
import { localHttpServer } from "../../../../tooling/testing/local-http.js";
import type { LocalResponse } from "../../../../tooling/testing/local-http.js";
import { timestampResponse } from "./timestamp-response.js";
import type { TimestampSigner } from "./timestamp-response.js";

const run = promisify(execFile);

const tsaSigner = Effect.gen(function* () {
  const certificateDer = yield* validationFixture("tsa.der");
  const path = fileURLToPath(
    new URL("../../../../tooling/testing/fixtures/validation/tsa.p12", import.meta.url),
  );
  return yield* Effect.promise(async (): Promise<TimestampSigner> => {
    const { stdout } = await run("openssl", [
      "pkcs12",
      "-in",
      path,
      "-passin",
      "pass:changeit",
      "-nocerts",
      "-nodes",
    ]);
    const pem = /-----BEGIN PRIVATE KEY-----([^-]+)-----END/.exec(stdout)?.[1] ?? "";
    const privateKey = await crypto.subtle.importKey(
      "pkcs8",
      Buffer.from(pem, "base64"),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return {
      certificate: pkijs.Certificate.fromBER(new Uint8Array(certificateDer).buffer),
      certificateDer,
      privateKey,
    };
  });
});

const requestedSerial = (body: Uint8Array) => {
  const request = new pkijs.OCSPRequest({
    schema: asn1js.fromBER(new Uint8Array(body).buffer).result,
  });
  const serial = request.tbsRequest.requestList[0]?.reqCert.serialNumber.valueBlock.valueHexView;
  return serial === undefined ? "" : Buffer.from(serial).toString("hex");
};

export const inProcessEvidenceServers = Effect.gen(function* () {
  const signer = yield* tsaSigner;
  const signerCertificate = pkijs.Certificate.fromBER(
    new Uint8Array(yield* validationFixture("signer.der")).buffer,
  );
  const serialOf = ({ serialNumber }: pkijs.Certificate) =>
    Buffer.from(serialNumber.valueBlock.valueHexView).toString("hex");
  const statuses = new Map([
    [serialOf(signerCertificate), yield* validationFixture("good.der")],
    [serialOf(signer.certificate), yield* validationFixture("tsa-good.der")],
  ]);
  const server = yield* localHttpServer(async (request): Promise<LocalResponse> => {
    if (request.pathname === "/tsa")
      return {
        status: 200,
        headers: { "content-type": "application/timestamp-reply" },
        body: await timestampResponse(request.bodyBytes, signer, { primitiveContent: true }),
      };
    const status =
      request.pathname === "/ocsp" ? statuses.get(requestedSerial(request.bodyBytes)) : undefined;
    return status === undefined
      ? { status: 404 }
      : { status: 200, headers: { "content-type": "application/ocsp-response" }, body: status };
  });
  return { tsaUrl: `${server.baseUrl}/tsa`, ocspUrl: `${server.baseUrl}/ocsp` };
});

export const timestampImprint = Effect.fnUntraced(function* (digest: Uint8Array) {
  const signer = yield* tsaSigner;
  const genTime = yield* DateTime.nowAsDate;
  return yield* Effect.promise(async () => {
    const request = new pkijs.TimeStampReq({
      version: 1,
      messageImprint: new pkijs.MessageImprint({
        hashAlgorithm: new pkijs.AlgorithmIdentifier({
          algorithmId: "2.16.840.1.101.3.4.2.1",
          algorithmParams: new asn1js.Null(),
        }),
        hashedMessage: new asn1js.OctetString({ valueHex: new Uint8Array(digest).buffer }),
      }),
    });
    const response = await timestampResponse(
      new Uint8Array(request.toSchema().toBER(false)),
      signer,
      { primitiveContent: true, genTime },
    );
    const token = pkijs.TimeStampResp.fromBER(new Uint8Array(response).buffer).timeStampToken;
    return new Uint8Array(token?.toSchema().toBER(false) ?? new ArrayBuffer(0));
  });
});

export const timestampToken = Effect.fnUntraced(function* (content: Uint8Array) {
  const digest = yield* Effect.promise(() =>
    crypto.subtle.digest("SHA-256", new Uint8Array(content)),
  );
  return yield* timestampImprint(new Uint8Array(digest));
});
