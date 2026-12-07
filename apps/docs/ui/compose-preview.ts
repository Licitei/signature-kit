import { Mount } from "@effect/ui";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { paintPage } from "@signature-kit/browser/viewer";
import {
  contractTemplate,
  evidenceReportTemplate,
  receiptTemplate,
  sampleEvidence,
} from "@signature-kit/engine/templates";
import { Effect, Schema } from "effect";

export const ComposeTemplate = Schema.Literals(["contract", "report", "receipt"]);
export type ComposeTemplate = typeof ComposeTemplate.Type;

export const previewChoices = [
  { id: "contract", pt: "Contrato", en: "Contract", pages: 2 },
  { id: "report", pt: "Relatório", en: "Report", pages: 1 },
  { id: "receipt", pt: "Recibo", en: "Receipt", pages: 1 },
] satisfies ReadonlyArray<{
  id: ComposeTemplate;
  pt: string;
  en: string;
  pages: number;
}>;

const templates = {
  contract: () => contractTemplate(),
  report: () => evidenceReportTemplate(sampleEvidence),
  receipt: receiptTemplate,
};

export const ComposePreviewMount = Mount.make(
  "ComposePreviewMount",
  { args: {} },
  (element: HTMLElement) =>
    Effect.gen(function* () {
      const client = yield* LocalClient;
      for (const { id } of previewChoices) {
        const layout = element.querySelector(`[data-compose-template="${id}"]`);
        const canvases = layout?.querySelectorAll("canvas");
        if (canvases === undefined) return { ok: false };
        yield* Effect.acquireUseRelease(
          client.composePdf({ document: templates[id]() }),
          (revision) =>
            Effect.forEach(
              canvases,
              (canvas, pageIndex) =>
                paintPage(canvas, { handle: revision.handle, pageIndex, scale: 1.5 }),
              { discard: true },
            ),
          (revision) => client.releaseDocument(revision.handle).pipe(Effect.ignore),
        );
      }
      return { ok: true };
    }).pipe(
      Effect.scoped,
      // [allow-provide: preview mounts its own browser client worker]
      Effect.provide(
        localClientLayer(
          () => new Worker(new URL("./compose-worker.ts", import.meta.url), { type: "module" }),
        ),
      ),
      Effect.orElseSucceed(() => ({ ok: false })),
    ),
);
