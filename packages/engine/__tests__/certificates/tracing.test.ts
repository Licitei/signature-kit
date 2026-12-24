import { readFile } from "node:fs/promises";

import { expect, layer } from "@effect/vitest";
import { Effect, Exit, Redacted } from "effect";

import { openA1Pkcs12 } from "../../src/a1-certificate";
import { Codecs } from "../../src/wasm/codecs";
import { codecsTestLayer } from "../fixtures/codecs.js";
import { recordSpans, spanNamed } from "../../../../tooling/testing/tracing.ts";

const readFixture = (name: string): Effect.Effect<Uint8Array<ArrayBuffer>> =>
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
  it.effect("records the PKCS#12 span without certificate material", () =>
    Effect.gen(function* () {
      const codecs = yield* Codecs;
      const pfx = yield* readFixture("lacuna-turing.pfx");
      const { exit, spans } = yield* recordSpans(
        openA1Pkcs12(pfx, Redacted.make("1234"), codecs, ({ certificate }) =>
          codecs.certificate(certificate),
        ),
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(spanNamed(spans, "local.a1.parsePkcs12")?.attributes).toMatchObject({
        certificateCount: expect.any(Number),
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
        openA1Pkcs12(pfx, Redacted.make("wrong-password"), codecs, () => Effect.void),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      const parse = spanNamed(spans, "local.a1.parsePkcs12");
      expect(parse?.status.code).toBe("error");
      expect(parse?.events.map((event) => event.name)).toContain("exception");
      expect(JSON.stringify(spans.map((span) => [span.attributes, span.events]))).not.toContain(
        "wrong-password",
      );
    }),
  );
});
