import { Array as Arr, Effect } from "effect";
import { Documents } from "@signature-kit/engine/engine";
import { LocalError } from "@signature-kit/engine/rpc";
import type { PdfRubricFields, RevisionRef } from "@signature-kit/engine/rpc";
import { PdfCoreLoader } from "@signature-kit/engine/wasm/pdf-signing-core";
import type { PdfCoreEditOperation } from "@signature-kit/engine/wasm/tool-schemas";

export const addRubricFields = Effect.fn(
  function* (revision: RevisionRef, fields: PdfRubricFields) {
    const documents = yield* Documents;
    const source = yield* documents.read(revision);
    const core = yield* yield* PdfCoreLoader;
    const report = yield* core.signatureFields(source);
    if (report.docMdp !== undefined || report.fields.some((field) => field.signed))
      return yield* new LocalError({ code: "documentLocked" });
    const names = new Set(
      [...report.fields, ...report.rubrics].map(({ name }) => name).concat(report.otherNames ?? []),
    );
    const { nextObjectNumber, pages, acroForm } = yield* core.document(source);
    let next = nextObjectNumber;
    const operations: PdfCoreEditOperation[] = [];
    if (!acroForm)
      operations.push({
        op: "set",
        target: { base: { kind: "catalog" } },
        key: "AcroForm",
        value: "<< /Fields [] >>",
      });
    for (const [name, widgets] of Object.entries(Arr.groupBy(fields, (field) => field.name))) {
      if (names.has(name)) return yield* new LocalError({ code: "fieldAmbiguous" });
      const parent = next++;
      const kids: string[] = [];
      for (const { page, rect } of widgets) {
        const target = pages[page];
        if (target === undefined) return yield* new LocalError({ code: "invalidPageIndex" });
        const [x, y, right, top] = rect;
        const [left, bottom, maxX, maxY] = target.cropBox;
        if (x < left || y < bottom || right > maxX || top > maxY || right <= x || top <= y)
          return yield* new LocalError({ code: "placementRectOutsidePage" });
        const number = next++;
        const ref = number + " 0 R";
        const pageRef =
          target.ref === undefined ? "" : `/P ${target.ref.number} ${target.ref.generation} R`;
        kids.push(ref);
        operations.push(
          {
            op: "setObject",
            ref: { number, generation: 0 },
            value: `<< /Type /Annot /Subtype /Widget /Parent ${parent} 0 R /Rect [${rect.map((n) => n.toFixed(6)).join(" ")}] /F 4 ${pageRef} >>`,
          },
          {
            op: "append",
            target: { base: { kind: "page", pageIndex: page } },
            key: "Annots",
            value: ref,
          },
        );
      }
      operations.push(
        {
          op: "setObject",
          ref: { number: parent, generation: 0 },
          value: `<< /FT /Btn /Ff 65537 /T (${name}) /Kids [${kids.join(" ")}] >>`,
        },
        {
          op: "append",
          target: { base: { kind: "catalog" }, path: ["AcroForm"] },
          key: "Fields",
          value: parent + " 0 R",
        },
      );
    }
    const output = yield* core.edit(source, operations, { mode: "incremental" });
    return yield* documents.open(output, { transfer: true });
  },
  Effect.catchTag("PdfCoreError", ({ code }) =>
    Effect.fail(new LocalError({ code: "pdfPrepareFailed", pdfCode: code })),
  ),
);
