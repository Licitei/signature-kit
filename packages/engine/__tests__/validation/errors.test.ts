import { describe, expect, it } from "vitest";
import {
  EvidenceFetchCode,
  EvidenceFetchError,
  evidenceFetchErrorMessages,
  RevocationError,
  revocationErrorMessages,
  RevocationReason,
} from "../../src/validation/config.js";
import { Locale } from "../../src/locale.js";

describe("validation error catalogs", () => {
  it.each(Locale.literals)("covers every revocation reason in %s", (locale) => {
    for (const code of RevocationReason.literals) {
      const message = revocationErrorMessages[locale][code];
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toMatch(/https?:|\/\//);
    }
  });

  it.each(Locale.literals)("covers every evidence fetch code in %s", (locale) => {
    for (const code of EvidenceFetchCode.literals) {
      const message = evidenceFetchErrorMessages[locale][code];
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toMatch(/https?:|\/\//);
    }
  });

  it("derives each error message from its code without operation or status details", () => {
    for (const code of RevocationReason.literals) {
      expect(new RevocationError({ code }).message).toBe(revocationErrorMessages["en-US"][code]);
    }
    for (const code of EvidenceFetchCode.literals) {
      const error = new EvidenceFetchError({ code, operation: "ocsp", status: 503 });
      expect(error.message).toBe(evidenceFetchErrorMessages["en-US"][code]);
      expect(error.message).not.toContain("503");
    }
  });
});
