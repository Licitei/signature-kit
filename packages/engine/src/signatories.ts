import { Schema } from "effect";
import type { PdfSignatureFields } from "./rpc-signing.js";

export const SignatoryId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,48}$/));
export type SignatoryId = typeof SignatoryId.Type;

export const Signatory = Schema.Struct({
  id: SignatoryId,
  name: Schema.NonEmptyString.check(Schema.isMaxLength(160)),
  role: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(160))),
  document: Schema.optional(
    Schema.String.check(
      Schema.isPattern(
        /^(?:\d{11}|\d{3}\.\d{3}\.\d{3}-\d{2}|\d{14}|\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})$/,
      ),
    ),
  ),
  organization: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(160))),
});
export type Signatory = typeof Signatory.Type;

export const Signatories = Schema.Array(Signatory).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(6),
  Schema.makeFilter((signatories: ReadonlyArray<Signatory>) =>
    new Set(signatories.map(({ id }) => id)).size === signatories.length
      ? true
      : "Signatory ids must be unique",
  ),
);
export type Signatories = typeof Signatories.Type;

export const signatureFieldName = (id: SignatoryId) => `signature-${id}`;
export const rubricFieldName = (id: SignatoryId) => `rubric-${id}`;

export const rubricSignatureName = (rubric: string) =>
  rubric.startsWith("rubric-") ? `signature-${rubric.slice("rubric-".length)}` : undefined;

export const SIGNATURE_FIELD_SIZE = { width: 208, height: 74 };

export type SignatoryProgress = {
  readonly id: SignatoryId;
  readonly declared: boolean;
  readonly signed: boolean;
  readonly signaturePage: number | undefined;
  readonly rubricPages: ReadonlyArray<number>;
  readonly rubricated: boolean;
  readonly rubricForeign: boolean;
};

export const signatoryProgress = (
  report: PdfSignatureFields,
  ids: ReadonlyArray<SignatoryId>,
): ReadonlyArray<SignatoryProgress> =>
  ids.map((id) => {
    const field = report.fields.find(({ name }) => name === signatureFieldName(id));
    const rubric = report.rubrics.find(({ name }) => name === rubricFieldName(id));
    const signedEnd = field?.signature?.revisionEnd;
    const own =
      rubric !== undefined &&
      rubric.stamped &&
      signedEnd !== undefined &&
      rubric.revisionEnd === signedEnd;
    return {
      id,
      declared: field !== undefined,
      signed: field?.signed === true,
      signaturePage: field?.widgets[0]?.page,
      rubricPages: (rubric?.widgets ?? []).flatMap(({ page }) =>
        page === undefined ? [] : [page],
      ),
      rubricated: rubric === undefined || own,
      rubricForeign: rubric !== undefined && rubric.stamped && !own,
    };
  });
