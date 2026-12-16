import { Effect, MutableRef } from "effect";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { localHttpServer } from "./local-http.js";
import type { LocalResponse } from "./local-http.js";

const run = promisify(execFile);
const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST",
  "access-control-allow-headers": "accept, content-type",
};

export type RuntimeContractPki = {
  readonly host: string;
  readonly ocspUrl: string;
  readonly crlUrl: string;
  readonly tsaUrl: string;
  readonly ca: Uint8Array<ArrayBuffer>;
  readonly caSha256: string;
  readonly caNotAfter: Date;
  readonly ocspSigner: Uint8Array<ArrayBuffer>;
  readonly ocspSignerCertificate: Uint8Array<ArrayBuffer>;
  readonly tsaCertificate: Uint8Array<ArrayBuffer>;
  readonly revokedSigner: Uint8Array<ArrayBuffer>;
  readonly revokedSignerCertificate: Uint8Array<ArrayBuffer>;
  readonly requests: () => ReadonlyArray<string>;
  readonly identifyingHeaders: () => ReadonlyArray<string>;
};

const identifying = ["cookie", "authorization", "referer", "x-app-id"];

export const runtimeContractPki = (host: string) =>
  Effect.gen(function* () {
    const dir = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "signature-kit-contract-"))),
      (path) => Effect.promise(() => rm(path, { force: true, recursive: true })),
    );
    const file = (name: string) => join(dir, name);
    const openssl = (...args: ReadonlyArray<string>) =>
      run("openssl", [...args], { cwd: dir }).then(({ stdout }) => stdout);
    const sequence = MutableRef.make(0);
    const server = yield* localHttpServer(async (request): Promise<LocalResponse> => {
      if (request.method === "OPTIONS")
        return {
          status: 204,
          headers: {
            ...cors,
            "access-control-allow-headers":
              request.headers["access-control-request-headers"] ??
              cors["access-control-allow-headers"],
          },
        };
      const requestNumber = MutableRef.incrementAndGet(sequence);
      if (request.method === "GET" && request.pathname === "/crl") {
        await openssl("ca", "-config", file("ca.cnf"), "-gencrl", "-out", file("crl.pem"));
        await openssl("crl", "-in", "crl.pem", "-outform", "DER", "-out", "crl.der");
        return {
          status: 200,
          headers: { ...cors, "content-type": "application/pkix-crl" },
          body: await readFile(file("crl.der")),
        };
      }
      if (request.method === "POST" && request.pathname === "/ocsp") {
        const query = `ocsp-${requestNumber}.der`;
        const reply = `ocsp-${requestNumber}-reply.der`;
        await writeFile(file(query), request.bodyBytes);
        await openssl(
          "ocsp",
          "-index",
          "index.txt",
          "-CA",
          "ca.pem",
          "-rsigner",
          "ca.pem",
          "-rkey",
          "ca.key",
          "-reqin",
          query,
          "-respout",
          reply,
          "-resp_no_certs",
          "-ndays",
          "1",
        );
        return {
          status: 200,
          headers: { ...cors, "content-type": "application/ocsp-response" },
          body: await readFile(file(reply)),
        };
      }
      if (request.method === "POST" && request.pathname === "/tsa") {
        const query = `tsa-${requestNumber}.der`;
        const reply = `tsa-${requestNumber}-reply.der`;
        await writeFile(file(query), request.bodyBytes);
        await openssl("ts", "-reply", "-config", "ca.cnf", "-queryfile", query, "-out", reply);
        return {
          status: 200,
          headers: { ...cors, "content-type": "application/timestamp-reply" },
          body: await readFile(file(reply)),
        };
      }
      return { status: 404, headers: cors };
    });
    const base = server.baseUrl.replace("127.0.0.1", host);
    yield* Effect.promise(async () => {
      await openssl(
        "req",
        "-x509",
        "-days",
        "30",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-sha256",
        "-subj",
        "/CN=Runtime Contract CA",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign,digitalSignature",
        "-keyout",
        "ca.key",
        "-out",
        "ca.pem",
      );
      await writeFile(file("index.txt"), "");
      await writeFile(file("serial"), "1000\n");
      await writeFile(file("crlnumber"), "1000\n");
      await writeFile(file("tsa.serial"), "01\n");
      const leaf = (name: string, extensions: ReadonlyArray<string>) => [
        `[${name}]`,
        "basicConstraints=critical,CA:FALSE",
        "keyUsage=critical,digitalSignature,nonRepudiation",
        "subjectAltName=otherName:2.16.76.1.3.1;UTF8:0101199012345678909",
        `crlDistributionPoints=URI:${base}/crl`,
        ...extensions,
      ];
      await writeFile(
        file("ca.cnf"),
        [
          "[ca]",
          "default_ca=local",
          "[local]",
          `database=${file("index.txt")}`,
          `new_certs_dir=${dir}`,
          `certificate=${file("ca.pem")}`,
          `private_key=${file("ca.key")}`,
          `serial=${file("serial")}`,
          `crlnumber=${file("crlnumber")}`,
          "default_md=sha256",
          "default_days=30",
          "default_crl_days=1",
          "policy=policy",
          "[policy]",
          "commonName=supplied",
          ...leaf("ocsp", [`authorityInfoAccess=OCSP;URI:${base}/ocsp`]),
          ...leaf("revoked", []),
          "[timestamping]",
          "basicConstraints=critical,CA:FALSE",
          "keyUsage=critical,digitalSignature",
          "extendedKeyUsage=critical,timeStamping",
          `authorityInfoAccess=OCSP;URI:${base}/ocsp`,
          "[tsa]",
          "default_tsa=tsa_local",
          "[tsa_local]",
          `serial=${file("tsa.serial")}`,
          `signer_cert=${file("tsa.pem")}`,
          `certs=${file("ca.pem")}`,
          `signer_key=${file("tsa.key")}`,
          "signer_digest=sha256",
          "default_policy=1.3.6.1.4.1.12345.1",
          "digests=sha256,sha384,sha512",
          "ess_cert_id_alg=sha256",
          "",
        ].join("\n"),
      );
      for (const [name, subject, extensions] of [
        ["ocsp", "/CN=Runtime Contract Signer:12345678909", "ocsp"],
        ["revoked", "/CN=Runtime Contract Revoked:12345678909", "revoked"],
        ["tsa", "/CN=Runtime Contract TSA", "timestamping"],
      ] as const) {
        await openssl(
          "req",
          "-new",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-subj",
          subject,
          "-keyout",
          `${name}.key`,
          "-out",
          `${name}.csr`,
        );
        await openssl(
          "ca",
          "-config",
          "ca.cnf",
          "-batch",
          "-notext",
          "-extensions",
          extensions,
          "-in",
          `${name}.csr`,
          "-out",
          `${name}.pem`,
        );
        await openssl(
          "pkcs12",
          "-export",
          "-inkey",
          `${name}.key`,
          "-in",
          `${name}.pem`,
          "-certfile",
          "ca.pem",
          "-passout",
          "pass:changeit",
          "-out",
          `${name}.p12`,
        );
      }
      await openssl(
        "ca",
        "-config",
        "ca.cnf",
        "-revoke",
        "revoked.pem",
        "-crl_reason",
        "keyCompromise",
      );
      for (const name of ["ca", "ocsp", "revoked", "tsa"])
        await openssl("x509", "-in", `${name}.pem`, "-outform", "DER", "-out", `${name}.der`);
    });
    const bytes = (name: string) =>
      Effect.promise(async () => new Uint8Array(await readFile(file(name))));
    const ca = yield* bytes("ca.der");
    const caNotAfter = yield* Effect.promise(() =>
      openssl("x509", "-in", "ca.pem", "-noout", "-enddate"),
    );
    return {
      host,
      ocspUrl: `${base}/ocsp`,
      crlUrl: `${base}/crl`,
      tsaUrl: `${base}/tsa`,
      ca,
      caSha256: createHash("sha256").update(ca).digest("hex"),
      caNotAfter: new Date(caNotAfter.trim().replace(/^notAfter=/, "")),
      ocspSigner: yield* bytes("ocsp.p12"),
      ocspSignerCertificate: yield* bytes("ocsp.der"),
      tsaCertificate: yield* bytes("tsa.der"),
      revokedSigner: yield* bytes("revoked.p12"),
      revokedSignerCertificate: yield* bytes("revoked.der"),
      requests: () =>
        server.requests.flatMap(({ method, pathname }) =>
          method === "OPTIONS" ? [] : [`${method} ${pathname}`],
        ),
      identifyingHeaders: () =>
        server.requests.flatMap(({ method, headers }) =>
          method === "OPTIONS" ? [] : identifying.filter((name) => name in headers),
        ),
    } satisfies RuntimeContractPki;
  });
