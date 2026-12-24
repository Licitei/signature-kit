import { expect, layer } from "@effect/vitest";
import { readFile } from "node:fs/promises";
import { Digest } from "effect/crypto";
import { a1Profile } from "../../src/a1-certificate";
import { parseX509 as parseCertificate } from "../../src/certificates/certificate";
import { parsePkcs12 } from "../../src/crypto/pkcs12";
import { webCryptoLayer } from "../../src/engine";
import { CodecCertificateSchema, Codecs } from "../../src/wasm/codecs";
import { Effect, Layer, Redacted, Result, Schema } from "effect";
import { codecsTestLayer } from "../fixtures/codecs.js";

const testPassword = Redacted.make("test1234");
const lacunaPassword = Redacted.make("1234");

const readFixture = (name: string): Effect.Effect<Uint8Array> =>
  Effect.promise(
    async () => new Uint8Array(await readFile(new URL(`./fixtures/${name}`, import.meta.url))),
  );

const parseX509 = (der: Uint8Array) =>
  Codecs.use((codecs) => parseCertificate(der, codecs)).pipe(
    Effect.catchTag("PdfCoreError", Effect.die),
  );

const loadCertificate = (name: string, password: Redacted.Redacted<string>) =>
  Effect.gen(function* () {
    const codecs = yield* Codecs;
    const digest = yield* Digest.Digest;
    const pfx = yield* readFixture(name);
    const { certificate } = yield* parsePkcs12(pfx, password, codecs);
    return yield* Effect.all({
      x509: parseX509(certificate),
      profile: a1Profile(certificate, digest, codecs),
    });
  });

const concatBytes = (...chunks: Uint8Array[]): Uint8Array => {
  const result = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  chunks.reduce((offset, chunk) => {
    result.set(chunk, offset);
    return offset + chunk.length;
  }, 0);
  return result;
};

const derLength = (length: number): Uint8Array =>
  length < 0x80
    ? new Uint8Array([length])
    : length < 0x100
      ? new Uint8Array([0x81, length])
      : new Uint8Array([0x82, length >> 8, length & 0xff]);

const der = (tag: number, content: Uint8Array): Uint8Array =>
  concatBytes(new Uint8Array([tag]), derLength(content.length), content);

const sequence = (...children: Uint8Array[]): Uint8Array => der(0x30, concatBytes(...children));
const set = (...children: Uint8Array[]): Uint8Array => der(0x31, concatBytes(...children));
const primitive = (tag: number, value: Uint8Array): Uint8Array => der(tag, value);
const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const time = (tag: number, value: string): Uint8Array => primitive(tag, text(value));
const contextConstructed = (tag: number, ...children: Uint8Array[]): Uint8Array =>
  der(0xa0 | tag, concatBytes(...children));

const distinguishedName = (
  value: Uint8Array,
  oid: Uint8Array = new Uint8Array([0x55, 0x04, 0x03]),
): Uint8Array => sequence(set(sequence(primitive(0x06, oid), value)));

const utf8Name = (value: string): Uint8Array => distinguishedName(primitive(0x0c, text(value)));

const subjectAltNameExtension = (generalNames: Uint8Array): Uint8Array =>
  contextConstructed(
    3,
    sequence(
      sequence(primitive(0x06, new Uint8Array([0x55, 0x1d, 0x11])), primitive(0x04, generalNames)),
    ),
  );

const algorithm = sequence(
  primitive(0x06, new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02])),
);
const publicKey = concatBytes(
  sequence(
    primitive(0x06, new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01])),
    primitive(0x06, new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07])),
  ),
  primitive(0x03, new Uint8Array(66).fill(0x04, 1, 2)),
);
const signatureValue = primitive(0x03, new Uint8Array([0x00]));

const minimalX509 = (
  validity: Uint8Array,
  issuer: Uint8Array = utf8Name("Issuer"),
  subject: Uint8Array = utf8Name("Subject"),
  generalNames: Uint8Array | null = null,
): Uint8Array => {
  const tbs = [
    contextConstructed(0, primitive(0x02, new Uint8Array([0x02]))),
    primitive(0x02, new Uint8Array([0x01])),
    algorithm,
    issuer,
    validity,
    subject,
    sequence(publicKey),
  ];
  if (generalNames !== null) tbs.push(subjectAltNameExtension(generalNames));
  return sequence(sequence(...tbs), algorithm, signatureValue);
};
const minimalX509WithVersion = (validity: Uint8Array, version: Uint8Array): Uint8Array => {
  const tbs = [
    version,
    primitive(0x02, new Uint8Array([0x01])),
    algorithm,
    utf8Name("Issuer"),
    validity,
    utf8Name("Subject"),
    sequence(publicKey),
  ];
  return sequence(sequence(...tbs), algorithm, signatureValue);
};

type X509Tags = Partial<{
  certificate: number;
  tbs: number;
  serial: number;
  issuer: number;
  spki: number;
}>;

const minimalX509WithTags = (tags: X509Tags): Uint8Array => {
  const issuer = der(
    tags.issuer ?? 0x30,
    concatBytes(
      set(
        sequence(
          primitive(0x06, new Uint8Array([0x55, 0x04, 0x03])),
          primitive(0x0c, text("Issuer")),
        ),
      ),
    ),
  );
  const tbs = der(
    tags.tbs ?? 0x30,
    concatBytes(
      primitive(tags.serial ?? 0x02, new Uint8Array([0x01])),
      algorithm,
      issuer,
      validity(time(23, "240101000000Z"), time(23, "250101000000Z")),
      utf8Name("Subject"),
      der(tags.spki ?? 0x30, publicKey),
    ),
  );
  return der(tags.certificate ?? 0x30, concatBytes(tbs, algorithm, signatureValue));
};

const validity = (notBefore: Uint8Array, notAfter: Uint8Array): Uint8Array =>
  sequence(notBefore, notAfter);

layer(Layer.mergeAll(webCryptoLayer, codecsTestLayer))("certificates", (it) => {
  it.effect("extracts subject issuer validity fingerprint from a PKCS#12 certificate", () =>
    Effect.gen(function* () {
      const { x509, profile } = yield* loadCertificate("test-certificate.pfx", testPassword);

      expect(x509.serialNumber).not.toBe("");
      expect(x509.publicKeyDer.byteLength).toBeGreaterThan(0);
      expect(x509.subject.commonName).toBe("Test Company LTDA");
      expect(x509.subject.organization).toBe("Test Org");
      expect(x509.subject.country).toBe("BR");
      expect(x509.subject.raw.length).toBeGreaterThan(0);
      expect(x509.issuer.commonName).toBe("Test Company LTDA");
      expect(x509.issuer.organization).toBe("Test Org");
      expect(x509.validity.notAfter.getTime()).toBeGreaterThan(x509.validity.notBefore.getTime());
      expect(profile.fingerprintSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(profile.subjectName).toBe("Test Company LTDA");
    }),
  );

  it.effect("extracts CPF and CNPJ from ICP-Brasil subjectAltName otherName", () =>
    Effect.gen(function* () {
      const turing = yield* loadCertificate("lacuna-turing.pfx", lacunaPassword);
      const wayne = yield* loadCertificate("lacuna-wayne.pfx", lacunaPassword);

      expect(turing.profile.brazilian.cpf).toBe("56072386105");
      expect(turing.profile.holderKind).toBe("e-cpf");
      expect(turing.x509.subjectAltName).toContain("CPF=56072386105");
      expect(wayne.profile.brazilian.cnpj).toBe("34785515000166");
      expect(wayne.profile.holderKind).toBe("e-cnpj");
      expect(wayne.x509.subjectAltName).toContain("CNPJ=34785515000166");
    }),
  );

  it.effect(
    "rejects missing or fractional seconds and impossible dates in X.509 validity times",
    () =>
      Effect.gen(function* () {
        const generalizedTime = yield* parseX509(
          minimalX509(validity(time(24, "20500228010203Z"), time(24, "20510228010203Z"))),
        );

        expect(generalizedTime.validity.notBefore.toISOString()).toBe("2050-02-28T01:02:03.000Z");

        const malformedTimes = [
          "2401010000Z",
          "240101000000.5Z",
          "241301000000Z",
          "240231000000Z",
          "240101240000Z",
          "240101006000Z",
          "240101000060Z",
          "240101000000",
          "240101000000Z ",
          "240101000000+0000",
          "240101000000+2460",
        ];
        for (const malformed of malformedTimes) {
          const result = yield* Effect.result(
            parseX509(minimalX509(validity(time(23, malformed), time(23, "250101000000Z")))),
          );
          expect(Result.isFailure(result), malformed).toBe(true);
          if (Result.isFailure(result)) {
            expect(result.failure.code).toBe("certificates.X509_PARSE_FAILED");
          }
        }

        for (const malformedGeneralized of [
          "20490101000000Z",
          "205001010000Z",
          "20500101000000.5Z",
        ]) {
          const result = yield* Effect.result(
            parseX509(
              minimalX509(validity(time(24, malformedGeneralized), time(24, "20510101000000Z"))),
            ),
          );
          expect(Result.isFailure(result), malformedGeneralized).toBe(true);
          if (Result.isFailure(result)) {
            expect(result.failure.code).toBe("certificates.X509_PARSE_FAILED");
          }
        }
      }),
  );
  it.effect("rejects malformed validity and explicit version structures", () =>
    Effect.gen(function* () {
      const validValidity = validity(time(23, "240101000000Z"), time(23, "250101000000Z"));
      for (const versionValue of [0, 1, 2]) {
        const result = yield* Effect.result(
          parseX509(
            minimalX509WithVersion(
              validValidity,
              contextConstructed(0, primitive(0x02, new Uint8Array([versionValue]))),
            ),
          ),
        );
        expect(Result.isSuccess(result), `version ${versionValue}`).toBe(true);
      }
      const malformed: ReadonlyArray<readonly [string, Uint8Array]> = [
        [
          "validity child extra",
          minimalX509(
            sequence(
              time(23, "240101000000Z"),
              time(23, "250101000000Z"),
              time(23, "250201000000Z"),
            ),
          ),
        ],
        [
          "validity interval inverted",
          minimalX509(validity(time(23, "250101000000Z"), time(23, "240101000000Z"))),
        ],
        [
          "version wrapper not constructed",
          minimalX509WithVersion(validValidity, primitive(0x80, new Uint8Array([0x00]))),
        ],
        [
          "version child wrong type",
          minimalX509WithVersion(
            validValidity,
            contextConstructed(0, primitive(0x04, new Uint8Array([0x00]))),
          ),
        ],
        [
          "version out of range",
          minimalX509WithVersion(
            validValidity,
            contextConstructed(0, primitive(0x02, new Uint8Array([0x03]))),
          ),
        ],
      ];

      for (const [label, malformedDer] of malformed) {
        const result = yield* Effect.result(parseX509(malformedDer));
        expect(Result.isFailure(result), label).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.code, label).toBe("certificates.X509_PARSE_FAILED");
        }
      }
    }),
  );

  it.effect("rejects an empty X.509 issuer name", () =>
    Effect.gen(function* () {
      const result = yield* Effect.result(
        parseX509(
          minimalX509(validity(time(23, "240101000000Z"), time(23, "250101000000Z")), sequence()),
        ),
      );

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure.code).toBe("certificates.X509_PARSE_FAILED");
      }
    }),
  );

  it.effect("rejects an X.509 issuer without an AttributeTypeAndValue", () =>
    Effect.gen(function* () {
      const result = yield* Effect.result(
        parseX509(
          minimalX509(
            validity(time(23, "240101000000Z"), time(23, "250101000000Z")),
            sequence(set()),
          ),
        ),
      );

      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure.code).toBe("certificates.X509_PARSE_FAILED");
      }
    }),
  );

  it.effect("rejects an X.509 certificate without a signature algorithm or a public key", () =>
    Effect.gen(function* () {
      const head = [
        primitive(0x02, new Uint8Array([0x01])),
        sequence(),
        utf8Name("Issuer"),
        validity(time(23, "240101000000Z"), time(23, "250101000000Z")),
        utf8Name("Subject"),
      ];
      const complete = head.toSpliced(1, 1, algorithm);
      const certificate = (tbs: ReadonlyArray<Uint8Array>, signature: Uint8Array) =>
        sequence(sequence(...tbs), signature, signatureValue);
      const parse = (bytes: Uint8Array) => Effect.result(parseX509(bytes));
      expect(
        Result.isSuccess(yield* parse(certificate([...complete, sequence(publicKey)], algorithm))),
      ).toBe(true);
      for (const incomplete of [
        certificate([...head, sequence(publicKey)], sequence()),
        certificate([...complete, sequence()], algorithm),
        certificate([...complete, sequence(publicKey)], sequence()),
      ]) {
        const result = yield* parse(incomplete);
        expect(Result.isFailure(result) && result.failure.code).toBe(
          "certificates.X509_PARSE_FAILED",
        );
      }
    }),
  );

  it.effect("rejects X.509 nodes with non-universal required tags", () =>
    Effect.gen(function* () {
      const malformed: ReadonlyArray<readonly [string, Uint8Array]> = [
        ["certificate tag", minimalX509WithTags({ certificate: 0x31 })],
        ["certificate class", minimalX509WithTags({ certificate: 0xa0 })],
        ["tbs tag", minimalX509WithTags({ tbs: 0x31 })],
        ["tbs class", minimalX509WithTags({ tbs: 0xa0 })],
        ["serial tag", minimalX509WithTags({ serial: 0x04 })],
        ["issuer tag", minimalX509WithTags({ issuer: 0x31 })],
        ["spki tag", minimalX509WithTags({ spki: 0x31 })],
      ];

      for (const [label, malformedDer] of malformed) {
        const result = yield* Effect.result(parseX509(malformedDer));
        expect(Result.isFailure(result), label).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.code, label).toBe("certificates.X509_PARSE_FAILED");
        }
      }
    }),
  );

  it.effect("preserves unfamiliar issuer attribute OIDs in raw output", () =>
    Effect.gen(function* () {
      const parsed = yield* parseX509(
        minimalX509(
          validity(time(23, "240101000000Z"), time(23, "250101000000Z")),
          distinguishedName(
            primitive(0x0c, text("Custom Issuer")),
            new Uint8Array([0x2a, 0x03, 0x04]),
          ),
        ),
      );

      expect(parsed.issuer.raw).toBe("1.2.3.4=Custom Issuer");
    }),
  );

  it.effect("decodes X.509 UniversalString values as UTF-32BE", () =>
    Effect.gen(function* () {
      const universalSubject = distinguishedName(
        primitive(
          0x1c,
          new Uint8Array([0x00, 0x00, 0x00, 0x4f, 0x00, 0x00, 0x00, 0x6c, 0x00, 0x00, 0x00, 0xe1]),
        ),
      );
      const parsed = yield* parseX509(
        minimalX509(
          validity(time(23, "240101000000Z"), time(23, "250101000000Z")),
          utf8Name("Issuer"),
          universalSubject,
        ),
      );

      expect(parsed.subject.commonName).toBe("Olá");
      expect(parsed.subject.raw).toBe("CN=Olá");
    }),
  );

  it.effect("unwraps directoryName subject alternative names", () =>
    Effect.gen(function* () {
      const parsed = yield* parseX509(
        minimalX509(
          validity(time(23, "240101000000Z"), time(23, "250101000000Z")),
          utf8Name("Issuer"),
          utf8Name("Subject"),
          sequence(contextConstructed(4, utf8Name("Alt Name"))),
        ),
      );

      expect(parsed.subjectAltName).toBe("CN=Alt Name");
    }),
  );

  it.effect("renders binary IP address and registered ID subject alternative names", () =>
    Effect.gen(function* () {
      const parsed = yield* parseX509(
        minimalX509(
          validity(time(23, "240101000000Z"), time(23, "250101000000Z")),
          utf8Name("Issuer"),
          utf8Name("Subject"),
          sequence(
            primitive(0x87, new Uint8Array([127, 0, 0, 1])),
            primitive(
              0x87,
              new Uint8Array([
                0x20, 0x01, 0x0d, 0xb8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
                0x00, 0x01,
              ]),
            ),
            primitive(0x88, new Uint8Array([0x2a, 0x03, 0x04])),
          ),
        ),
      );

      expect(parsed.subjectAltName).toBe("127.0.0.1, 2001:db8::1, 1.2.3.4");
    }),
  );

  it.effect("keeps parse failures in the typed Effect error channel", () =>
    Effect.gen(function* () {
      const truncated = yield* Effect.result(parseX509(Uint8Array.of(0x30, 0x82, 0x01)));

      expect(Result.isFailure(truncated)).toBe(true);
      if (Result.isFailure(truncated)) {
        expect(truncated.failure.code).toBe("certificates.X509_PARSE_FAILED");
        expect(truncated.failure.asn1Code).toBe("asn1.DECODE_ERROR");
      }
    }),
  );

  it.effect("decodes a codecs certificate report through its schema", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const { certificate } = yield* parsePkcs12(
        yield* readFixture("lacuna-wayne.pfx"),
        lacunaPassword,
        codecs,
      );
      const report = yield* codecs.certificate(certificate);
      const decoded = yield* Schema.decodeUnknownEffect(CodecCertificateSchema)(report);
      expect(decoded.holderKind).toBe("e-cnpj");
      expect(decoded.cnpj).toBe("34785515000166");
    }),
  );

  it.effect("parses the Lacuna ICP-Brasil fixture sweep", () =>
    Effect.gen(function* () {
      const turing = yield* loadCertificate("lacuna-turing.pfx", lacunaPassword);
      const frobenius = yield* loadCertificate("lacuna-frobenius.pfx", lacunaPassword);
      const fermat = yield* loadCertificate("lacuna-fermat.pfx", lacunaPassword);
      const wayne = yield* loadCertificate("lacuna-wayne.pfx", lacunaPassword);

      expect(turing.profile.brazilian.cpf).toBe("56072386105");
      expect(frobenius.profile.brazilian.cpf).toBe("87378011126");
      expect(fermat.profile.brazilian.cpf).toBe("47363361886");
      expect(wayne.profile.brazilian.cnpj).toBe("34785515000166");
    }),
  );
});
