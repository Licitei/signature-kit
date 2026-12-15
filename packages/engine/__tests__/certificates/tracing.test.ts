import { readFile } from "node:fs/promises";

import { expect, layer } from "@effect/vitest";
import { Effect, Exit, Redacted } from "effect";

import { parseX509 } from "../../src/certificates/certificate";
import { parsePkcs12 } from "../../src/crypto/pkcs12";
import { Codecs } from "../../src/wasm/codecs";
import { codecsTestLayer } from "../fixtures/codecs.js";
import { childSpans, recordSpans, spanNamed } from "../../../../tooling/testing/tracing.ts";

const readFixture = (name: string): Effect.Effect<Uint8Array> =>
  Effect.promise(
    async () => new Uint8Array(await readFile(new URL(`./fixtures/${name}`, import.meta.url))),
  );

const stringValues = (spans: ReadonlyArray<{ readonly attributes: object }>): string =>
  JSON.stringify(
    spans.map((span) =>
      Object.entries(span.attributes).filter(([key]) => key !== "code.stacktrace"),
    ),
  );

layer(codecsTestLayer)("certificate tracing", (it) => {
  it.effect("records PKCS#12 and X.509 parse spans without certificate material", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const pfx = yield* readFixture("lacuna-turing.pfx");
      const { exit, spans } = yield* recordSpans(
        parsePkcs12(pfx, Redacted.make("1234"), codecs).pipe(
          Effect.flatMap(({ certificate }) => parseX509(certificate, codecs)),
          Effect.withSpan("certificates.readPkcs12"),
        ),
      );
      expect(Exit.isSuccess(exit)).toBe(true);

      const parse = spanNamed(spans, "certificates.readPkcs12");
      expect(spanNamed(spans, "certificates.parseX509")?.attributes).toMatchObject({
        "signature_kit.certificate.bytes": expect.any(Number),
      });
      const children = childSpans(spans, parse).map((span) => span.name);
      expect(children).toContain("crypto.pkcs12.parse");
      expect(children).toContain("certificates.parseX509");
      expect(spanNamed(spans, "crypto.pkcs12.parse")?.attributes).toMatchObject({
        "signature_kit.pkcs12.bytes": expect.any(Number),
      });

      const recorded = stringValues(spans);
      expect(recorded).not.toContain("56072386105");
      const subject = Exit.isSuccess(exit) ? exit.value.subject.commonName : null;
      expect(subject).not.toBeNull();
      expect(recorded).not.toContain(subject ?? "");
      expect(recorded).not.toContain('"1234"');
    }),
  );

  it.effect("marks a wrong password as a span error", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const pfx = yield* readFixture("lacuna-turing.pfx");
      const { exit, spans } = yield* recordSpans(
        parsePkcs12(pfx, Redacted.make("wrong-password"), codecs).pipe(
          Effect.withSpan("certificates.readPkcs12"),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(spanNamed(spans, "crypto.pkcs12.parse")?.status.code).toBe("error");
      const parse = spanNamed(spans, "certificates.readPkcs12");
      expect(parse?.status.code).toBe("error");
      expect(parse?.events.map((event) => event.name)).toContain("exception");
      expect(JSON.stringify(spans.map((span) => [span.attributes, span.events]))).not.toContain(
        "wrong-password",
      );
    }),
  );
});
