import { Effect, Redacted } from "effect";
import { expect } from "vitest";
import { Document, Page, Text } from "../../packages/engine/dist/compose.js";
import type { ComposeDocument } from "../../packages/engine/dist/compose.js";
import type { ValidationReport } from "../../packages/engine/dist/document-validation.js";
import type { ExtractedText } from "../../packages/engine/dist/parser-schemas.js";
import type {
  A1OpenInput,
  A1SignDocument,
  Handle,
  PdfVerificationReport,
  RevisionRef,
} from "../../packages/engine/dist/rpc.js";

export type RuntimeContractAssembly<E> = {
  readonly compose: (document: ComposeDocument) => Effect.Effect<RevisionRef, E>;
  readonly open: (bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<RevisionRef, E>;
  readonly export: (handle: Handle) => Effect.Effect<Uint8Array<ArrayBuffer>, E>;
  readonly release: (handle: Handle) => Effect.Effect<void, E>;
  readonly signA1: (
    credentials: A1OpenInput,
    document: A1SignDocument,
  ) => Effect.Effect<Uint8Array<ArrayBuffer>, E>;
  readonly verify: (revision: RevisionRef) => Effect.Effect<PdfVerificationReport, E>;
  readonly validateOffline: (revision: RevisionRef) => Effect.Effect<ValidationReport, E>;
  readonly extractText: (bytes: Uint8Array<ArrayBuffer>) => Effect.Effect<ExtractedText, E>;
};

const marker = "SignatureKit runtime contract";

export const runRuntimeContract = <E>(
  assembly: RuntimeContractAssembly<E>,
  pfx: Uint8Array<ArrayBuffer>,
) =>
  Effect.gen(function* () {
    const handles: Array<Handle> = [];
    yield* Effect.gen(function* () {
      const keep = (revision: RevisionRef) =>
        Effect.acquireRelease(Effect.succeed(revision), ({ handle }) =>
          assembly.release(handle).pipe(Effect.orDie),
        ).pipe(Effect.tap(({ handle }) => Effect.sync(() => handles.push(handle))));
      const composed = yield* keep(yield* assembly.compose(Document(Page([Text(marker)]))));
      const pdf = yield* assembly.export(composed.handle);
      expect(pdf.buffer).toBeInstanceOf(ArrayBuffer);
      expect(new TextDecoder().decode(pdf.subarray(0, 5))).toBe("%PDF-");
      expect((yield* assembly.extractText(pdf)).text).toContain(marker);

      const signed = yield* assembly.signA1(
        { pfx: Redacted.make(pfx), password: Redacted.make("changeit") },
        { pdf, field: { kind: "lastPage", size: { width: 220, height: 70 } }, stamp: "classic" },
      );
      expect(signed.buffer).toBeInstanceOf(ArrayBuffer);
      expect(signed.byteLength).toBeGreaterThan(pdf.byteLength);
      const revision = yield* keep(yield* assembly.open(signed));
      const verification = yield* assembly.verify(revision);
      expect(verification.signatures.map(({ integrity }) => integrity)).toEqual(["valid"]);
      const report = yield* assembly.validateOffline(revision);
      expect(report.signatures.map(({ integrity }) => integrity.status)).toEqual(["intact"]);

      const broken = new TextEncoder().encode("%PDF-1.7\nbroken");
      expect(yield* Effect.flip(assembly.extractText(broken))).toMatchObject({
        _tag: "LocalError",
        code: "pdfReadFailed",
      });
    }).pipe(Effect.scoped);

    expect(handles).toHaveLength(2);
    for (const handle of handles)
      expect(yield* Effect.flip(assembly.export(handle))).toMatchObject({
        _tag: "LocalError",
        code: "unknownHandle",
      });
  });
