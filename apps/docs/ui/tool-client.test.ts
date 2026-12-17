import { A1Details } from "@signature-kit/engine/contracts/signing";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { certificateReport } from "./tool-client";

const notBefore = Date.UTC(2026, 0, 1);
const notAfter = Date.UTC(2027, 0, 1);
const dayMillis = 24 * 60 * 60 * 1000;

const details = Schema.decodeUnknownEffect(A1Details)({
  holderKind: "e-cpf",
  subjectName: "FULANA DE TAL:12345678909",
  notBefore: new Date(notBefore),
  notAfter: new Date(notAfter),
  issuerName: "AC Teste",
  fingerprintSha256: "a".repeat(64),
  serialNumber: "0a1b2c",
  cpf: "12345678909",
  cnpj: null,
  organization: null,
});

const reportAt = (now: number) =>
  Effect.runPromise(
    TestClock.setTime(now).pipe(
      Effect.andThen(details),
      Effect.flatMap(certificateReport),
      Effect.provide(TestClock.layer()),
    ),
  );

describe("certificateReport", () => {
  it("copies only fields that readA1 returns", async () => {
    const report = await reportAt(notBefore);
    expect(report).toEqual({
      holder: "FULANA DE TAL:12345678909",
      holderKind: "e-cpf",
      cpf: "12345678909",
      cnpj: null,
      organization: null,
      issuer: "AC Teste",
      serialNumber: "0a1b2c",
      fingerprint: "a".repeat(64),
      validFrom: notBefore,
      validTo: notAfter,
      status: "valid",
      daysUntilExpiry: 365,
      elapsed: 0,
    });
  });

  it("derives validity from the Clock at each boundary", async () => {
    const cases = [
      [notBefore - 1, "notYetValid", 366, 0],
      [notBefore, "valid", 365, 0],
      [notAfter - dayMillis, "valid", 1, 364 / 365],
      [notAfter - 1, "valid", 1, (notAfter - 1 - notBefore) / (notAfter - notBefore)],
      [notAfter, "valid", 0, 1],
      [notAfter + 1, "expired", 0, 1],
    ] as const;
    for (const [now, status, daysUntilExpiry, elapsed] of cases) {
      const report = await reportAt(now);
      expect({ now, status: report.status, days: report.daysUntilExpiry }).toEqual({
        now,
        status,
        days: daysUntilExpiry,
      });
      expect(report.elapsed).toBeCloseTo(elapsed, 10);
    }
  });
});
