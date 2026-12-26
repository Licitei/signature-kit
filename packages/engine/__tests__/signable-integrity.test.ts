import { describe, expect, layer } from "@effect/vitest";
import { Effect, Result } from "effect";
import { TestClock } from "effect/testing";
import { trustAt } from "../../../tooling/testing/cosign.js";
import { pdfObjects } from "../../../tooling/testing/fixtures/local/pdf.js";
import { Documents } from "@signature-kit/engine/engine";
import { PdfSignatures } from "@signature-kit/engine/pdf-signatures";
import { composeStamp, signatoryAppearance, stampViews } from "@signature-kit/engine/pdf-stamps";
import type { StampView } from "@signature-kit/engine/pdf-stamps";
import { composeView } from "@signature-kit/engine/pdf-ui";
import { PdfVerification } from "@signature-kit/engine/pdf-verification";
import type { RevisionRef } from "@signature-kit/engine/rpc-signing";
import { rubricFieldName, signatoryProgress } from "@signature-kit/engine/signatories";
import type { Signatory } from "@signature-kit/engine/signatories";
import { PdfCore } from "@signature-kit/engine/wasm/pdf-core";
import { brands } from "./compose/letterhead-fixtures.js";
import { Signable, signers } from "./compose/signable-fixtures.js";
import {
  exported,
  openSession,
  prepareAs,
  signableLayer,
  signAs,
  signatureReport,
  trustRoot,
  verified,
  words,
} from "./fixtures/signable.js";

const latin = new TextDecoder("latin1");
const person = {
  id: "contratante",
  name: "SignatureKit Test Person",
  document: "00000000001",
} satisfies Signatory;
const alice = {
  id: "contratante",
  name: "Alice Lima",
  document: "123.456.789-09",
} satisfies Signatory;

const contract = (signatories: ReadonlyArray<Signatory>, size = 5) =>
  composeView(Signable, {
    kind: "contract",
    design: "classic",
    brand: brands.logo,
    signatories,
    size,
  });

const forgeValue = (bytes: Uint8Array, original: Uint8Array, name: string, value: string) => {
  const text = latin.decode(bytes);
  const title = Array.from({ length: name.length }, (_, index) =>
    name.charCodeAt(index).toString(16).padStart(4, "0").toUpperCase(),
  ).join("");
  const found = new RegExp(
    `(\\d+) 0 obj\\n<< (/FT /Btn /Ff 65537 /T <FEFF${title}>[^\\n]*) >>`,
  ).exec(latin.decode(original));
  const number = Number(found?.[1] ?? 0);
  const previous = [...text.matchAll(/startxref\s+(\d+)/g)].at(-1)?.[1] ?? "0";
  const root = [...text.matchAll(/\/Root (\d+ \d+ R)/g)].at(-1)?.[1] ?? "1 0 R";
  const size = Math.max(...[...text.matchAll(/\/Size (\d+)/g)].map((match) => Number(match[1])));
  const body = `${number} 0 obj\n<< ${found?.[2] ?? ""} /V (${value}) >>\nendobj\n`;
  const offset = bytes.length;
  const update =
    `${body}xref\n${number} 1\n${String(offset).padStart(10, "0")} 00000 n \n` +
    `trailer\n<< /Root ${root} /Size ${size} /Prev ${previous} >>\nstartxref\n${offset + body.length}\n%%EOF\n`;
  const forged = new Uint8Array(bytes.length + update.length);
  forged.set(bytes);
  forged.set(new TextEncoder().encode(update), bytes.length);
  return { forged, found: number > 0 };
};

layer(signableLayer, { buildPerTest: true })((it) => {
  describe("rubric integrity", () => {
    it.effect.each([
      { count: 1, docMdp: undefined },
      { count: 2, docMdp: undefined },
      { count: 6, docMdp: undefined },
      { count: 1, docMdp: 2 },
      { count: 2, docMdp: 2 },
      { count: 6, docMdp: 2 },
    ] satisfies ReadonlyArray<{ readonly count: number; readonly docMdp: 2 | undefined }>)(
      "compare accepts a contract rubricated by $count signatories (DocMDP $docMdp)",
      ({ count, docMdp }) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const documents = yield* Documents;
          const verification = yield* PdfVerification;
          const people = signers(count);
          const sent = yield* documents.open(yield* contract(people));
          const current = yield* Effect.reduce(
            people,
            (): RevisionRef => sent,
            (revision, signatory, index) =>
              signAs(revision, {
                signatory,
                options: index === 0 && docMdp !== undefined ? { docMdp } : {},
              }),
          );
          const bytes = yield* exported(current);
          expect(yield* signatureReport(bytes)).toEqual({ valid: count, coversWhole: true });
          expect(latin.decode(bytes)).toMatch(/\/Subtype \/Widget \/T \(1\) \/F 4 \/Parent/);
          const returned = yield* documents.open(bytes);
          const report = yield* verification.compare(sent, returned, {
            trust: [yield* trustRoot],
            at: trustAt,
          });
          expect(report.reasons).toEqual([]);
          expect(report.verdict).toBe("signedAsExpected");
          expect(report.signatures.flatMap(({ mdp }) => mdp?.violations ?? [])).toEqual([]);
          const pdf = yield* PdfSignatures;
          const progress = signatoryProgress(
            yield* pdf.fields(returned),
            people.map(({ id }) => id),
          );
          expect(progress.every((entry) => entry.rubricated && !entry.rubricForeign)).toBe(true);
        }),
      120_000,
    );

    it.effect.each([{ order: [0, 1] }, { order: [1, 0] }])(
      "a certified contract signs in order $order",
      ({ order }) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const documents = yield* Documents;
          const verification = yield* PdfVerification;
          const people = signers(2);
          const sent = yield* documents.open(yield* contract(people));
          const current = yield* Effect.reduce(
            order,
            (): RevisionRef => sent,
            (revision, index, step) => {
              const signatory = people[index];
              if (signatory === undefined) return Effect.die("signers");
              return signAs(revision, {
                signatory,
                options: step === 0 ? { docMdp: 2 } : {},
              });
            },
          );
          const report = yield* verification.compare(sent, current, {
            trust: [yield* trustRoot],
            at: trustAt,
          });
          expect(report.reasons).toEqual([]);
          expect((yield* verified(current)).signatures.map(({ mdp }) => mdp?.violations)).toEqual([
            [],
            undefined,
          ]);
        }),
      60_000,
    );

    it.effect(
      "flags a rubric value written outside the signatory's own signature",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const verification = yield* PdfVerification;
          const people = signers(2);
          const [first, second] = people;
          if (first === undefined || second === undefined) return yield* Effect.die("signers");
          const draft = yield* contract(people);
          const sent = yield* documents.open(draft);
          const certified = yield* signAs(sent, { signatory: first, options: { docMdp: 2 } });
          const early = forgeValue(
            yield* exported(certified),
            draft,
            rubricFieldName(second.id),
            "XX",
          );
          expect(early.found).toBe(true);
          const tampered = yield* documents.open(early.forged);
          const ids = people.map(({ id }) => id);
          expect(
            signatoryProgress(yield* pdf.fields(tampered), ids).map((entry) => [
              entry.rubricated,
              entry.rubricForeign,
            ]),
          ).toEqual([
            [true, false],
            [false, true],
          ]);
          expect(yield* Effect.flip(signAs(tampered, { signatory: second }))).toMatchObject({
            code: "rubricForeignValue",
          });
          const options = { trust: [yield* trustRoot], at: trustAt };
          expect((yield* verification.compare(sent, tampered, options)).reasons).toContain(
            "unexpectedChange",
          );

          const both = yield* signAs(certified, { signatory: second });
          const late = forgeValue(yield* exported(both), draft, rubricFieldName(first.id), "ZZ");
          const rewritten = yield* documents.open(late.forged);
          expect(
            signatoryProgress(yield* pdf.fields(rewritten), ids).map((entry) => [
              entry.rubricated,
              entry.rubricForeign,
            ]),
          ).toEqual([
            [false, true],
            [true, false],
          ]);
          expect((yield* verification.compare(sent, rewritten, options)).reasons).toContain(
            "unexpectedChange",
          );
        }),
      60_000,
    );

    it.effect(
      "treats only read-only rubric- push buttons as rubrics",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const button = (name: string, flags: number, extra: string) =>
            `<< /Type /Annot /Subtype /Widget /FT /Btn /Ff ${flags} /T (${name}) /P 3 0 R /Rect [20 20 80 40] ${extra} >>`;
          const objects = [
            "<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R 6 0 R 7 0 R 8 0 R] >> >>",
            "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << >> /Annots [5 0 R 6 0 R 7 0 R 8 0 R] >>",
            "<< /Length 1 >>\nstream\nq\nendstream",
            button("Imprimir", 65536, "/A << /S /Named /N /Print >>"),
            button("Enviar", 65537, ""),
            button("rubric-solto", 65536, ""),
            button("rubric-acao", 65537, "/A << /S /Named /N /Print >>"),
          ];
          const foreign = yield* documents.open(pdfObjects(objects));
          const report = yield* pdf.fields(foreign);
          expect(report.rubrics).toEqual([]);
          expect([...(report.otherNames ?? [])].sort()).toEqual([
            "Enviar",
            "Imprimir",
            "rubric-acao",
            "rubric-solto",
          ]);
          const session = yield* openSession("ecpf");
          const facts = yield* pdf.stampFacts(session);
          const data = { ...facts };
          for (const name of ["Imprimir", "Enviar", "rubric-solto", "rubric-acao"]) {
            const mark = yield* composeStamp(stampViews.compact, {
              data,
              size: { width: 60, height: 20 },
            });
            const failure = yield* Effect.flip(
              pdf.prepare(foreign, {
                session,
                policy: "cades",
                field: {
                  kind: "create",
                  name: "Assinatura",
                  page: 0,
                  rect: [100, 100, 260, 160],
                },
                appearance: { kind: "visible" },
                rubric: { name, marks: [{ width: 60, height: 20, pdf: mark }] },
              }),
            );
            expect(failure, name).toMatchObject({ code: "fieldNotFound" });
          }
        }),
      60_000,
    );

    it.effect(
      "composes one rubric mark per widget size on mixed /Rotate pages",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const core = yield* PdfCore;
          const [first] = signers(1);
          if (first === undefined) return yield* Effect.die("signers");
          const draft = yield* contract([first], 14);
          const turned = yield* core.edit(
            draft,
            [0, 2].map((pageIndex): Parameters<typeof core.edit>[1][number] => ({
              op: "set",
              target: { base: { kind: "page", pageIndex } },
              key: "Rotate",
              value: pageIndex === 0 ? "90" : "270",
            })),
          );
          const source = yield* documents.open(turned);
          const fields = yield* pdf.fields(source);
          const pages = new Set(
            fields.rubrics.flatMap(({ widgets }) => widgets.map((w) => w.page)),
          );
          expect(pages.size).toBe(4);
          const Wide: StampView = (h, { size }) =>
            h.view
              .style({ ...size, justify: "center" })
              .children(h.text.style({ fontSize: 7, textAlign: "center" }).children("rubricado"));
          const session = yield* openSession("ecpf");
          const appearance = yield* signatoryAppearance({
            report: fields,
            id: first.id,
            facts: yield* pdf.stampFacts(session),
            rubric: Wide,
          });
          expect(appearance.rubric?.marks.map(({ width, height }) => width > height)).toEqual([
            false,
            true,
          ]);
          const prepared = yield* pdf.prepare(source, { session, policy: "cades", ...appearance });
          const signed = yield* exported(
            (yield* pdf.confirm(prepared.preparationId)).signedRevision,
          );
          expect(yield* signatureReport(signed)).toEqual({ valid: 1, coversWhole: true });
          const marks = (yield* words(signed)).filter(
            ({ text, page }) => page < pages.size && (text === "rubricado" || text === "rubric"),
          );
          expect(marks.map(({ page, text }) => [page, text])).toEqual([
            [0, "rubric"],
            [1, "rubricado"],
            [2, "rubric"],
            [3, "rubricado"],
          ]);
          const tall = marks.map(({ box }) => box[3] - box[1]);
          for (const [index, { box }] of marks.entries()) {
            expect(box[2] - box[0]).toBeGreaterThan(box[3] - box[1]);
            expect(tall[index]).toBeCloseTo(tall[1] ?? 0, 1);
          }
          const single = {
            ...appearance.rubric,
            marks: (appearance.rubric?.marks ?? []).slice(0, 1),
          };
          const missing = yield* Effect.flip(
            pdf.prepare(source, {
              session,
              policy: "cades",
              ...appearance,
              rubric: { name: rubricFieldName(first.id), marks: single.marks },
            }),
          );
          expect(missing).toMatchObject({ code: "pdfPrepareFailed" });
        }),
      60_000,
    );
  });

  describe("stamp identity", () => {
    it.effect(
      "refuses a certificate that is not the declared signatory",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const documents = yield* Documents;
          const source = yield* documents.open(yield* contract([alice], 1));
          const refused = yield* Effect.flip(
            signAs(source, { signatory: alice, holder: "ecpf", declared: true }),
          );
          expect(refused).toMatchObject({ code: "signatoryMismatch" });
          const byName = yield* Effect.flip(
            signAs(source, {
              signatory: { id: alice.id, name: alice.name },
              holder: "ecpf",
              declared: true,
            }),
          );
          expect(byName).toMatchObject({ code: "signatoryMismatch" });
          const signed = yield* exported(
            yield* signAs(source, { signatory: person, holder: "ecpf", declared: true }),
          );
          expect(yield* signatureReport(signed)).toEqual({ valid: 1, coversWhole: true });
        }),
      60_000,
    );

    it.effect(
      "refuses a stamp whose identity, time or legal level the certificate does not prove",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const source = yield* documents.open(yield* contract([alice], 1));
          const session = yield* openSession("ecpf");
          const report = yield* pdf.fields(source);
          const facts = yield* pdf.stampFacts(session);
          expect(facts).toMatchObject({
            name: "SignatureKit Test Person",
            document: "***.000.000-**",
            issuer: "SignatureKit Test Intermediate",
            level: "electronic",
          });
          const forgeries: ReadonlyArray<typeof facts> = [
            { ...facts, name: alice.name },
            { ...facts, level: "icpBrasil" },
            { ...facts, issuer: "AC Forjada v5" },
            { ...facts, document: "***.456.789-**" },
            { ...facts, signedAt: new Date(facts.signedAt.getTime() - 3 * 60 * 1000) },
          ];
          for (const forged of forgeries) {
            const appearance = yield* signatoryAppearance({ report, id: alice.id, facts: forged });
            const failure = yield* Effect.flip(
              pdf.prepare(source, {
                session,
                policy: "cades",
                ...appearance,
                appearance: { ...appearance.appearance, signedAt: facts.signedAt },
              }),
            );
            expect(failure).toMatchObject({
              code: "stampIdentityMismatch",
              stampReason: "contradictsCertificate",
            });
          }
          const Bare: StampView = (h, { size }) =>
            h.view.style(size).children(h.text.style({ fontSize: 8 }).children("Aprovado"));
          const nameless = yield* signatoryAppearance({
            report,
            id: alice.id,
            facts,
            stamp: Bare,
          });
          expect(
            yield* Effect.flip(pdf.prepare(source, { session, policy: "cades", ...nameless })),
          ).toMatchObject({
            code: "stampIdentityMismatch",
            stampReason: "contradictsCertificate",
          });
          const honest = yield* signatoryAppearance({ report, id: alice.id, facts });
          const invisible = yield* Effect.flip(
            pdf.prepare(source, {
              session,
              policy: "cades",
              ...honest,
              field: { kind: "create", name: "Oculta", page: 0, rect: [10, 10, 10, 10] },
            }),
          );
          expect(["stampNeedsVisibleField", "pdfPrepareFailed"]).toContain(invisible.code);
        }),
      60_000,
    );

    it.effect(
      "draws every rubric when the signature field is created while signing",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const draft = yield* documents.open(
            pdfObjects([
              "<< /Type /Catalog /Pages 2 0 R >>",
              "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
              "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << >> >>",
              "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << >> >>",
            ]),
          );
          const name = rubricFieldName(person.id);
          const source = yield* pdf.addRubricFields(draft, [
            { name, page: 0, rect: [20, 20, 80, 40] },
            { name: `${name}-b`, page: 1, rect: [20, 20, 80, 40] },
          ]);
          const session = yield* openSession("ecpf");
          const Mark: StampView = (h, { size }) =>
            h.view.style(size).children(h.text.style({ fontSize: 7 }).children("rubricado"));
          const mark = yield* composeStamp(Mark, {
            data: yield* pdf.stampFacts(session),
            size: { width: 60, height: 20 },
          });
          const prepared = yield* pdf.prepare(source, {
            session,
            policy: "cades",
            field: { kind: "create", name: "Assinatura", page: 1, rect: [100, 100, 260, 160] },
            appearance: { kind: "visible" },
            rubric: { name, marks: [{ width: 60, height: 20, pdf: mark }] },
          });
          const signed = (yield* pdf.confirm(prepared.preparationId)).signedRevision;
          const shown = (yield* words(yield* exported(signed)))
            .filter(({ text }) => text === "rubricado")
            .map(({ page }) => page);
          expect(shown).toEqual([0]);
          expect(
            (yield* pdf.fields(signed)).rubrics.map(({ name: field, stamped }) => [field, stamped]),
          ).toEqual([
            [name, true],
            [`${name}-b`, false],
          ]);
        }),
      60_000,
    );

    it.effect.each([
      { text: "visible", show: "0 Tr 10 10 Td (*) Tj", reason: undefined },
      { text: "invisible", show: "3 Tr 10 10 Td (*) Tj", reason: "noReadableText" },
      { text: "clip-only", show: "7 Tr 10 10 Td (*) Tj", reason: "noReadableText" },
      { text: "off-page", show: "0 Tr 10 -300 Td (*) Tj", reason: "noReadableText" },
      { text: "no", show: "", reason: "noReadableText" },
      { text: "tiny", show: "0.05 0 0 0.05 10 10 Tm (*) Tj", reason: "noReadableText" },
      { text: "small", show: "0.5 0 0 0.5 10 10 Tm (*) Tj", reason: undefined },
      { text: "transparent", show: "/G0 gs 10 10 Td (*) Tj", reason: "noReadableText" },
      { text: "translucent", show: "/G1 gs 10 10 Td (*) Tj", reason: undefined },
      {
        text: "path-clipped",
        show: "ET 0 0 1 1 re W n BT /F1 8 Tf 10 10 Td (*) Tj",
        reason: "noReadableText",
      },
      {
        text: "path-framed",
        show: "ET 0 0 160 60 re W n BT /F1 8 Tf 10 10 Td (*) Tj",
        reason: undefined,
      },
      {
        text: "another",
        show: "0 Tr 10 10 Td (Someone Else) Tj",
        reason: "contradictsCertificate",
      },
    ])("proves the signer name of a custom stamp from $text text", ({ show, reason }) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(trustAt.getTime());
        const documents = yield* Documents;
        const pdf = yield* PdfSignatures;
        const session = yield* openSession("ecpf");
        const facts = yield* pdf.stampFacts(session);
        const content = `10 40 100 2 re f BT /F1 8 Tf ${show.replace("*", facts.name)} ET`;
        const stamp = pdfObjects([
          "<< /Type /Catalog /Pages 2 0 R >>",
          "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
          "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 160 60] /Contents 4 0 R /Resources << /ExtGState << /G0 << /ca 0 >> /G1 << /ca 0.5 >> >> /Font << /F1 5 0 R >> >> >>",
          `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
          "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        ]);
        const source = yield* documents.open(yield* contract([alice], 1));
        const prepared = yield* Effect.result(
          pdf.prepare(source, {
            session,
            policy: "cades",
            field: { kind: "create", name: "Nova", page: 0, rect: [10, 10, 170, 70] },
            appearance: { kind: "stamp", pdf: stamp, signedAt: facts.signedAt },
          }),
        );
        expect(
          Result.isFailure(prepared)
            ? [prepared.failure.code, prepared.failure.stampReason]
            : [prepared.success.stampCheck, undefined],
        ).toEqual([reason === undefined ? "textOnly" : "stampIdentityMismatch", reason]);
      }),
    );

    it.effect(
      "takes only role, reason and location from free stamp fields",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const source = yield* documents.open(yield* contract([person], 1));
          const session = yield* openSession("ecpf");
          const fields = {
            role: "Diretora",
            organization: "ACME FORJADA LTDA",
            name: "Outra Pessoa",
            issuer: "AC Forjada v5",
            level: "icpBrasil",
          };
          const appearance = yield* signatoryAppearance({
            report: yield* pdf.fields(source),
            id: person.id,
            facts: yield* pdf.stampFacts(session),
            fields,
          });
          const prepared = yield* pdf.prepare(source, { session, policy: "cades", ...appearance });
          const signed = yield* exported(
            (yield* pdf.confirm(prepared.preparationId)).signedRevision,
          );
          const text = (yield* words(signed)).map((word) => word.text).join(" ");
          expect(text).toContain("Diretora");
          for (const forged of ["ACME", "FORJADA", "Outra Pessoa", "AC Forjada"])
            expect(text).not.toContain(forged);
        }),
      60_000,
    );

    it.effect(
      "renders and checks the stamp in the one time zone the caller chose",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const source = yield* documents.open(yield* contract([person], 1));
          const session = yield* openSession("ecpf");
          const appearance = yield* signatoryAppearance({
            report: yield* pdf.fields(source),
            id: person.id,
            facts: yield* pdf.stampFacts(session),
            timeZone: "UTC",
          });
          expect(appearance.appearance.timeZone).toBe("UTC");
          const prepared = yield* pdf.prepare(source, { session, policy: "cades", ...appearance });
          const signed = yield* exported(
            (yield* pdf.confirm(prepared.preparationId)).signedRevision,
          );
          expect(yield* signatureReport(signed)).toEqual({ valid: 1, coversWhole: true });
          const text = (yield* words(signed)).map((word) => word.text).join(" ");
          expect(text).toContain("Assinado em 01/01/2027, 00:00 (UTC+00:00)");
        }),
      60_000,
    );

    it.effect(
      "uses one signing time for the stamp, the signature dictionary and the CMS",
      () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(trustAt.getTime());
          const documents = yield* Documents;
          const pdf = yield* PdfSignatures;
          const source = yield* documents.open(yield* contract([person], 1));
          const { prepared, facts } = yield* prepareAs(source, { signatory: person });
          expect(facts.signedAt).toEqual(trustAt);
          yield* TestClock.adjust("4 minutes");
          const receipt = yield* pdf.confirm(prepared.preparationId);
          expect(receipt.signedAt).toEqual(facts.signedAt);
          const [signature] = (yield* verified(receipt.signedRevision)).signatures;
          expect(signature?.claimedSigningTime).toEqual(facts.signedAt);
          const text = (yield* words(yield* exported(receipt.signedRevision)))
            .map((word) => word.text)
            .join(" ");
          expect(text).toContain("Assinado em 31/12/2026, 21:00 (UTC-03:00)");
          expect(text).toContain("SignatureKit Test Person");

          const late = yield* prepareAs(source, { signatory: person });
          yield* TestClock.adjust("16 minutes");
          expect(yield* Effect.flip(pdf.confirm(late.prepared.preparationId))).toMatchObject({
            code: "preparationExpired",
          });

          const session = yield* openSession("ecpf");
          const stale = yield* pdf.stampFacts(session);
          const appearance = yield* signatoryAppearance({
            report: yield* pdf.fields(source),
            id: person.id,
            facts: stale,
          });
          yield* TestClock.adjust("11 minutes");
          expect(
            yield* Effect.flip(pdf.prepare(source, { session, policy: "cades", ...appearance })),
          ).toMatchObject({ code: "stampTimeOutOfRange" });
        }),
      60_000,
    );
  });
});
