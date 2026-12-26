import { expect, it } from "@effect/vitest";
import * as asn1js from "asn1js";
import { Effect } from "effect";
import { Signature } from "effect/crypto";
import { readFile } from "node:fs/promises";
import * as pki from "pkijs";
import { webCryptoLayer } from "../../src/engine.js";
import {
  evaluateRevocation,
  statedRevocation,
  timestampRevocation,
} from "../../src/validation/revocation.js";
import { Codecs, RevocationVerdictReportSchema } from "../../src/wasm/codecs.js";
import { codecsTestLayer } from "../fixtures/codecs.js";

const fixture = (name: string) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await readFile(
          new URL(`../../../../tooling/testing/fixtures/validation/${name}.der`, import.meta.url),
        ),
      ),
  );

it.effect("validates OCSP and CRL signatures, authority, serial and validity", () =>
  Effect.gen(function* () {
    const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
    const [ca, signer, good, revoked, expired, wrong, crl] = yield* Effect.all([
      fixture("ca"),
      fixture("signer"),
      fixture("good"),
      fixture("revoked"),
      fixture("expired"),
      fixture("wrong-responder"),
      fixture("revoked-crl"),
    ]);
    const path = [signer, ca];
    const envelope = pki.OCSPResponse.fromBER(new Uint8Array(good));
    const response = envelope.responseBytes?.response.valueBlock.valueHexView;
    if (response === undefined) return yield* Effect.die("Missing OCSP response fixture");
    const basic = pki.BasicOCSPResponse.fromBER(new Uint8Array(response));
    const at = new Date(basic.tbsResponseData.producedAt.getTime() + 60_000);
    const future = new Date(at.getTime() + 2 * 86_400_000);

    expect(
      yield* evaluateRevocation({ ocsp: [good], crls: [] }, path, { at, horizon: at }, services),
    ).toEqual({
      kind: "verified",
      source: "ocsp",
      result: { status: "good" },
    });
    expect(
      yield* evaluateRevocation(
        { ocsp: [good, revoked], crls: [] },
        path,
        { at, horizon: at },
        services,
      ),
    ).toMatchObject({
      kind: "verified",
      source: "ocsp",
      result: { status: "revoked", reason: 1 },
    });
    expect(
      yield* evaluateRevocation({ ocsp: [], crls: [crl] }, path, { at, horizon: at }, services),
    ).toMatchObject({
      kind: "verified",
      source: "crl",
      result: { status: "revoked", reason: 1 },
    });
    expect(
      yield* evaluateRevocation(
        { ocsp: [expired], crls: [] },
        path,
        { at: future, horizon: future },
        services,
      ),
    ).toMatchObject({
      kind: "embeddedEvidence",
      reasons: ["outsideValidity"],
    });
    expect(
      yield* evaluateRevocation({ ocsp: [wrong], crls: [] }, path, { at, horizon: at }, services),
    ).toMatchObject({
      kind: "embeddedEvidence",
      reasons: ["unauthorizedResponder"],
    });
    expect(
      yield* evaluateRevocation({ ocsp: [good], crls: [] }, [], { at, horizon: at }, services),
    ).toMatchObject({
      kind: "embeddedEvidence",
      reasons: ["untrustedIssuer"],
    });

    const signature = basic.signature.valueBlock.valueHexView;
    signature[0] = (signature[0] ?? 0) ^ 1;
    const forged = new Uint8Array(basic.toSchema().toBER(false));
    expect(
      yield* evaluateRevocation({ ocsp: [forged], crls: [] }, path, { at, horizon: at }, services),
    ).toMatchObject({
      kind: "embeddedEvidence",
      reasons: ["invalidSignature"],
    });
  }).pipe(Effect.provide([webCryptoLayer, codecsTestLayer])),
);

it.effect("evaluates revocation for intermediate CAs across the entire chain", () =>
  Effect.gen(function* () {
    const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
    const commonName = (value: string) =>
      pki.AttributeTypeAndValue.fromBER(
        new asn1js.Sequence({
          value: [
            new asn1js.ObjectIdentifier({ value: "2.5.4.3" }),
            new asn1js.Utf8String({ value }),
          ],
        }).toBER(false),
      );
    const issue = async (
      name: string,
      serial: number,
      issuer: { readonly certificate: pki.Certificate; readonly key: CryptoKey } | undefined,
      ca: boolean,
    ) => {
      const keys = await crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 1024,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"],
      );
      const certificate = new pki.Certificate();
      certificate.version = 2;
      certificate.serialNumber = new asn1js.Integer({ value: serial });
      certificate.subject.typesAndValues.push(commonName(name));
      certificate.issuer.typesAndValues.push(
        ...(issuer?.certificate.subject.typesAndValues ?? [commonName(name)]),
      );
      certificate.notBefore.value = new Date("2020-01-01T00:00:00.000Z");
      certificate.notAfter.value = new Date("2040-01-01T00:00:00.000Z");
      await certificate.subjectPublicKeyInfo.importKey(keys.publicKey);
      if (ca) {
        const constraints = new pki.BasicConstraints({ cA: true });
        certificate.extensions = [
          new pki.Extension({
            extnID: "2.5.29.19",
            critical: true,
            extnValue: constraints.toSchema().toBER(false),
            parsedValue: constraints,
          }),
        ];
      }
      await certificate.sign(issuer?.key ?? keys.privateKey, "SHA-256");
      return {
        certificate,
        der: new Uint8Array(certificate.toSchema().toBER(false)),
        key: keys.privateKey,
      };
    };
    const issueCrl = async (
      issuer: { readonly certificate: pki.Certificate; readonly key: CryptoKey },
      revokedSerials: ReadonlyArray<number>,
    ) => {
      const crl = new pki.CertificateRevocationList();
      crl.version = 1;
      crl.issuer.typesAndValues.push(...issuer.certificate.subject.typesAndValues);
      crl.thisUpdate = new pki.Time({ type: 0, value: new Date("2022-01-01T00:00:00.000Z") });
      crl.nextUpdate = new pki.Time({ type: 0, value: new Date("2039-01-01T00:00:00.000Z") });
      if (revokedSerials.length > 0) {
        crl.revokedCertificates = revokedSerials.map(
          (serial) =>
            new pki.RevokedCertificate({
              userCertificate: new asn1js.Integer({ value: serial }),
              revocationDate: new pki.Time({
                type: 0,
                value: new Date("2021-06-01T00:00:00.000Z"),
              }),
            }),
        );
      }
      await crl.sign(issuer.key, "SHA-256");
      return new Uint8Array(crl.toSchema(true).toBER(false));
    };

    const chain = yield* Effect.promise(async () => {
      const root = await issue("Rev Chain Root", 1, undefined, true);
      const intermediate = await issue("Rev Chain Intermediate", 2, root, true);
      const leaf = await issue("Rev Chain Leaf", 3, intermediate, false);
      return {
        path: [leaf.der, intermediate.der, root.der],
        leafGood: await issueCrl(intermediate, []),
        leafRevoked: await issueCrl(intermediate, [3]),
        rootGood: await issueCrl(root, []),
        rootRevokesIntermediate: await issueCrl(root, [2]),
      };
    });
    const at = new Date("2026-06-01T00:00:00.000Z");

    expect(
      yield* evaluateRevocation(
        { ocsp: [], crls: [chain.leafGood, chain.rootGood] },
        chain.path,
        { at, horizon: at },
        services,
      ),
    ).toEqual({ kind: "verified", source: "crl", result: { status: "good" } });

    expect(
      yield* evaluateRevocation(
        { ocsp: [], crls: [chain.leafGood, chain.rootRevokesIntermediate] },
        chain.path,
        { at, horizon: at },
        services,
      ),
    ).toMatchObject({ kind: "verified", source: "crl", result: { status: "revoked" } });

    const beforeRevocation = new Date("2021-01-01T00:00:00.000Z");
    expect(
      yield* statedRevocation(
        { ocsp: [], crls: [chain.leafGood, chain.rootRevokesIntermediate] },
        chain.path,
        { at: beforeRevocation, horizon: at },
        services,
      ),
    ).toBeUndefined();
    expect(
      yield* statedRevocation(
        { ocsp: [], crls: [chain.rootRevokesIntermediate, chain.leafRevoked] },
        chain.path,
        { at: beforeRevocation, horizon: at },
        services,
      ),
    ).toEqual({
      kind: "verified",
      source: "crl",
      result: { status: "revoked", at: new Date("2021-06-01T00:00:00.000Z") },
    });

    const missingIntermediate = yield* evaluateRevocation(
      { ocsp: [], crls: [chain.leafGood] },
      chain.path,
      { at, horizon: at },
      services,
    );
    expect(missingIntermediate.kind).toBe("embeddedEvidence");
  }).pipe(Effect.provide([webCryptoLayer, codecsTestLayer])),
);

it("keeps the public order of the revocation verdict members", () => {
  expect(RevocationVerdictReportSchema.members.map(({ fields }) => fields.status.literal)).toEqual([
    "good",
    "unknown",
    "revoked",
    "malformed",
  ]);
});

type Answer = {
  readonly source?: "ocsp" | "crl";
  readonly number?: number;
  readonly issued: string;
  readonly produced?: string;
  readonly until?: string;
  readonly scope?: string;
  readonly revoked?: readonly [at: string, reason: number];
};

const issueAnswers = Effect.fn(function* (
  answers: ReadonlyArray<Answer>,
  expires = new Date("2040-01-01T00:00:00.000Z"),
) {
  return yield* Effect.promise(async () => {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const day = (value: string) => new Date(`2026-12-${value}T00:00:00.000Z`);
    const named = (value: string) =>
      pki.AttributeTypeAndValue.fromBER(
        new asn1js.Sequence({
          value: [
            new asn1js.ObjectIdentifier({ value: "2.5.4.3" }),
            new asn1js.Utf8String({ value }),
          ],
        }).toBER(false),
      );
    const uri = (value: string) =>
      new asn1js.Constructed({
        idBlock: { tagClass: 3, tagNumber: 0 },
        value: [
          new asn1js.Constructed({
            idBlock: { tagClass: 3, tagNumber: 0 },
            value: [
              new asn1js.Primitive({
                idBlock: { tagClass: 3, tagNumber: 6 },
                valueHex: new TextEncoder().encode(value),
              }),
            ],
          }),
        ],
      });
    const scopes = [...new Set(answers.flatMap(({ scope }) => (scope === undefined ? [] : scope)))];
    const certificateFor = async (name: string, serial: number) => {
      const certificate = new pki.Certificate();
      certificate.version = 2;
      certificate.serialNumber = new asn1js.Integer({ value: serial });
      certificate.subject.typesAndValues.push(named(name));
      certificate.issuer.typesAndValues.push(named("Hold CA"));
      certificate.notBefore.value = new Date("2020-01-01T00:00:00.000Z");
      certificate.notAfter.value = expires;
      if (scopes.length > 0)
        certificate.extensions = [
          new pki.Extension({
            extnID: "2.5.29.31",
            extnValue: new asn1js.Sequence({
              value: scopes.map((scope) => new asn1js.Sequence({ value: [uri(scope)] })),
            }).toBER(false),
          }),
        ];
      await certificate.subjectPublicKeyInfo.importKey(keys.publicKey);
      await certificate.sign(keys.privateKey, "SHA-256");
      return certificate;
    };
    const subject = await certificateFor("Held certificate", 7);
    const authority = await certificateFor("Hold CA", 1);
    const reasonCode = (reason: number) => new asn1js.Enumerated({ value: reason });
    const list = async ({ number, issued, until = "31", scope, revoked }: Answer) => {
      const crl = new pki.CertificateRevocationList();
      crl.version = 1;
      crl.issuer.typesAndValues.push(named("Hold CA"));
      crl.thisUpdate.value = day(issued);
      crl.nextUpdate = new pki.Time({ value: day(until) });
      const extensions = [
        ...(number === undefined
          ? []
          : [
              new pki.Extension({
                extnID: "2.5.29.20",
                extnValue: new asn1js.Integer({ value: number }).toBER(false),
              }),
            ]),
        ...(scope === undefined
          ? []
          : [
              new pki.Extension({
                extnID: "2.5.29.28",
                critical: true,
                extnValue: new asn1js.Sequence({ value: [uri(scope)] }).toBER(false),
              }),
            ]),
      ];
      if (extensions.length > 0) crl.crlExtensions = new pki.Extensions({ extensions });
      if (revoked !== undefined)
        crl.revokedCertificates = [
          new pki.RevokedCertificate({
            userCertificate: new asn1js.Integer({ value: 7 }),
            revocationDate: new pki.Time({ value: day(revoked[0]) }),
            crlEntryExtensions: new pki.Extensions({
              extensions: [
                new pki.Extension({
                  extnID: "2.5.29.21",
                  extnValue: reasonCode(revoked[1]).toBER(false),
                }),
              ],
            }),
          }),
        ];
      await crl.sign(keys.privateKey, "SHA-256");
      return new Uint8Array(crl.toSchema(true).toBER(false));
    };
    const response = async ({ issued, produced = issued, until = "31", revoked }: Answer) => {
      const certID = new pki.CertID();
      await certID.createForCertificate(subject, {
        hashAlgorithm: "SHA-1",
        issuerCertificate: authority,
      });
      const single = new pki.SingleResponse({ certID });
      single.certStatus =
        revoked === undefined
          ? new asn1js.Primitive({ idBlock: { tagClass: 3, tagNumber: 0 } })
          : new asn1js.Constructed({
              idBlock: { tagClass: 3, tagNumber: 1 },
              value: [
                new asn1js.GeneralizedTime({ valueDate: day(revoked[0]) }),
                new asn1js.Constructed({
                  idBlock: { tagClass: 3, tagNumber: 0 },
                  value: [reasonCode(revoked[1])],
                }),
              ],
            });
      single.thisUpdate = day(issued);
      single.nextUpdate = day(until);
      const basic = new pki.BasicOCSPResponse();
      basic.tbsResponseData.responderID = authority.subject;
      basic.tbsResponseData.producedAt = day(produced);
      basic.tbsResponseData.responses = [single];
      await basic.sign(keys.privateKey, "SHA-256");
      return new Uint8Array(
        new pki.OCSPResponse({
          responseStatus: new asn1js.Enumerated({ value: 0 }),
          responseBytes: new pki.ResponseBytes({
            responseType: "1.3.6.1.5.5.7.48.1.1",
            response: new asn1js.OctetString({ valueHex: basic.toSchema().toBER(false) }),
          }),
        })
          .toSchema()
          .toBER(false),
      );
    };
    return {
      path: [subject, authority].map(
        (certificate) => new Uint8Array(certificate.toSchema().toBER(false)),
      ),
      evidence: await Promise.all(
        answers.map(async (answer) => ({
          source: answer.source ?? "crl",
          bytes: await (answer.source === "ocsp" ? response(answer) : list(answer)),
        })),
      ),
    };
  });
});

const permutations = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  items.length < 2
    ? [items]
    : items.flatMap((item, index) =>
        permutations(items.toSpliced(index, 1)).map((rest) => [item, ...rest]),
      );

const hold = ["05", 6] as const;
const compromise = ["05", 1] as const;
const good = { status: "good" };
const held = { status: "revoked", at: new Date("2026-12-05T00:00:00.000Z"), reason: 6 };
const compromised = { ...held, reason: 1 };
const conflicts: ReadonlyArray<
  readonly [
    name: string,
    answers: ReadonlyArray<Answer>,
    signer: object,
    authority: "good" | "revoked" | "unknown",
  ]
> = [
  [
    "a newer list no longer has the hold",
    [{ issued: "09" }, { issued: "06", revoked: hold }],
    good,
    "good",
  ],
  [
    "only an older list lacks the hold",
    [{ issued: "03" }, { issued: "09", revoked: hold }],
    held,
    "unknown",
  ],
  [
    "a list of the same moment lacks the hold",
    [{ issued: "09" }, { issued: "09", revoked: hold }],
    held,
    "unknown",
  ],
  [
    "a higher CRL number of the same moment lacks the hold",
    [
      { number: 300, issued: "09" },
      { number: 29, issued: "09", revoked: hold },
    ],
    good,
    "good",
  ],
  [
    "the CRL number and the date disagree about the release",
    [
      { number: 4, issued: "10" },
      { number: 5, issued: "09", revoked: hold },
    ],
    held,
    "unknown",
  ],
  [
    "CRL numbers of two distribution points cannot be compared",
    [
      { number: 6, issued: "10", scope: "http://a.example/1.crl" },
      { number: 5, issued: "09", scope: "http://a.example/2.crl", revoked: hold },
    ],
    held,
    "unknown",
  ],
  [
    "a later list of another distribution point has no number",
    [
      { issued: "10", scope: "http://a.example/1.crl" },
      { number: 5, issued: "09", scope: "http://a.example/2.crl", revoked: hold },
    ],
    held,
    "unknown",
  ],
  [
    "two lists with one CRL number disagree about the hold",
    [
      { number: 4, issued: "11" },
      { number: 4, issued: "10", revoked: hold },
    ],
    held,
    "unknown",
  ],
  [
    "a newer list without a number lacks the hold",
    [{ issued: "11" }, { number: 4, issued: "10", revoked: hold }],
    good,
    "good",
  ],
  [
    "the release was issued after the validation time",
    [
      { number: 9, issued: "28" },
      { number: 4, issued: "10", revoked: hold },
    ],
    held,
    "unknown",
  ],
  [
    "the OCSP answer without the hold was produced after the validation time",
    [
      { source: "ocsp", issued: "11", produced: "28" },
      { issued: "10", revoked: hold },
    ],
    held,
    "unknown",
  ],
  [
    "a list issued after the validation time reports a revocation",
    [
      { number: 9, issued: "28", revoked: compromise },
      { number: 4, issued: "10" },
    ],
    good,
    "good",
  ],
  [
    "the release is out of date and a list older than the hold is not",
    [
      { number: 1, issued: "02" },
      { number: 4, issued: "10", revoked: hold },
      { number: 6, issued: "11", until: "12" },
    ],
    { status: "unknown" },
    "good",
  ],
  [
    "the release is an OCSP answer out of date and a list older than the hold is not",
    [
      { number: 1, issued: "02" },
      { source: "ocsp", issued: "10", revoked: hold },
      { source: "ocsp", issued: "11", until: "12" },
    ],
    { status: "unknown" },
    "good",
  ],
  [
    "a list out of date replaced one that is not",
    [
      { number: 1, issued: "02" },
      { number: 2, issued: "11", until: "12" },
    ],
    { status: "unknown" },
    "good",
  ],
  [
    "a later permanent revocation leaves the hold unexplained",
    [
      { number: 5, issued: "11", revoked: ["11", 4] },
      { number: 4, issued: "10", revoked: hold },
    ],
    { status: "revoked", at: new Date("2026-12-11T00:00:00.000Z"), reason: 4 },
    "unknown",
  ],
  [
    "the newer list with the hold is out of date",
    [{ issued: "03" }, { issued: "09", until: "10", revoked: hold }],
    held,
    "unknown",
  ],
  [
    "the release itself is out of date",
    [
      { issued: "10", until: "11" },
      { issued: "09", revoked: hold },
    ],
    { status: "unknown" },
    "good",
  ],
  [
    "a newer OCSP answer lifts the hold of a list",
    [
      { source: "ocsp", issued: "10" },
      { issued: "09", revoked: hold },
    ],
    good,
    "good",
  ],
  [
    "two OCSP answers of one moment differ in production time",
    [
      { source: "ocsp", issued: "09", produced: "11" },
      { source: "ocsp", issued: "09", produced: "10", revoked: hold },
    ],
    good,
    "good",
  ],
  [
    "a newer answer omits a permanent revocation",
    [
      { source: "ocsp", issued: "12" },
      { number: 9, issued: "11" },
      { number: 8, issued: "09", until: "10", revoked: compromise },
    ],
    compromised,
    "revoked",
  ],
  [
    "the hold became permanent",
    [{ issued: "08", revoked: hold }, { issued: "09", revoked: compromise }, { issued: "03" }],
    compromised,
    "revoked",
  ],
  [
    "two answers give the revocation different dates",
    [
      { issued: "09", revoked: ["05", 4] },
      { source: "ocsp", issued: "09", revoked: ["08", 4] },
    ],
    { ...held, reason: 4 },
    "unknown",
  ],
];

it.effect.each(conflicts)("judges a certificate alike in every order when %s", (conflict) =>
  Effect.gen(function* () {
    const [, answers, signer, authority] = conflict;
    const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
    const { path, evidence } = yield* issueAnswers(answers);
    for (const order of permutations(evidence)) {
      const pool = {
        ocsp: order.flatMap(({ source, bytes }) => (source === "ocsp" ? [bytes] : [])),
        crls: order.flatMap(({ source, bytes }) => (source === "crl" ? [bytes] : [])),
      };
      const at = new Date("2026-12-20T00:00:00.000Z");
      const report = yield* evaluateRevocation(pool, path, { at, horizon: at }, services);
      expect(report).toMatchObject({ kind: "verified", result: signer });
      const genTime = new Date(authority === "unknown" ? "2026-12-06" : "2026-12-02");
      const judged = yield* timestampRevocation(
        pool,
        path,
        { at: genTime, horizon: at },
        [],
        services,
      );
      expect(judged.status).toBe(authority);
    }
  }).pipe(Effect.provide([webCryptoLayer, codecsTestLayer])),
);

const validation = new Date("2026-12-20T00:00:00.000Z");
const signing = new Date("2026-12-07T00:00:00.000Z");
const omission: Answer = { number: 6, issued: "16" };

it.effect.each([
  ["a hold survives the omission", [{ issued: "08", revoked: hold }, omission], validation, held],
  ["an omission proves nothing", [omission], validation, { status: "unknown" }],
  ["an omission proves nothing about the past", [omission], signing, { status: "unknown" }],
  [
    "an earlier list still proves the past",
    [{ number: 5, issued: "08", until: "11" }, omission],
    signing,
    good,
  ],
  [
    "an earlier list out of date proves no current status",
    [{ number: 5, issued: "08", until: "11" }, omission],
    validation,
    { status: "unknown" },
  ],
  [
    "an explicit entry counts",
    [{ number: 6, issued: "16", revoked: compromise }],
    validation,
    compromised,
  ],
  ["a list of the last valid moment counts", [{ number: 5, issued: "12" }], validation, good],
  [
    "a permanent revocation after the signature keeps the hold that contains it",
    [
      { number: 4, issued: "08", revoked: hold },
      { number: 5, issued: "11", revoked: ["11", 4] },
    ],
    signing,
    held,
  ],
] as const satisfies ReadonlyArray<
  readonly [name: string, answers: ReadonlyArray<Answer>, at: Date, expected: object]
>)("reads lists issued after the certificate expired: %s", ([, answers, at, expected]) =>
  Effect.gen(function* () {
    const services = { codecs: yield* Codecs, signature: yield* Signature.Signature };
    const { path, evidence } = yield* issueAnswers(answers, new Date("2026-12-12T00:00:00.000Z"));
    for (const order of permutations(evidence)) {
      const pool = { ocsp: [], crls: order.map(({ bytes }) => bytes) };
      const report = yield* evaluateRevocation(pool, path, { at, horizon: validation }, services);
      expect(report).toMatchObject({ kind: "verified", result: expected });
    }
  }).pipe(Effect.provide([webCryptoLayer, codecsTestLayer])),
);
