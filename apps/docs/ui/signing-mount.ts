import { Mount } from "@effect/ui";
import { LocalClient, localClientLayer } from "@signature-kit/browser/client";
import { paintPage } from "@signature-kit/browser/viewer";
import { LocalError } from "@signature-kit/engine/rpc";
import type {
  A1SessionInfo,
  PdfInspection,
  PdfPrepareOptions,
  PdfViewport,
  PreparationId,
  RevisionRef,
} from "@signature-kit/engine/rpc";
import * as stylex from "@stylexjs/stylex";
import type {
  CompiledStyles,
  InlineStyles,
  StyleXArray,
  Theme,
  VarGroup,
} from "@stylexjs/stylex/lib/types/StyleXTypes";
import { Context, Effect, Fiber, Layer, Redacted, Result } from "effect";
import { captureDocsEvent } from "./analytics";
import { shell } from "./styles/shell";
import { describeError, unexpectedMessage } from "./tool-client";
import { signing } from "./tool-pages";

const renderScale = 1.5;

type SigningField =
  | {
      readonly kind: "create";
      readonly name: string;
      readonly page: number;
      readonly rect: readonly [number, number, number, number];
    }
  | { readonly kind: "existing"; readonly name: string };

type Entry = {
  file: File;
  revision: RevisionRef;
  inspection: PdfInspection;
  viewports: ReadonlyArray<PdfViewport>;
  images: ReadonlyArray<string>;
  visualImages?: ReadonlyArray<string>;
  field: SigningField | undefined;
  preparationId: PreparationId | undefined;
};

type StyleArg = StyleXArray<
  | null
  | undefined
  | boolean
  | CompiledStyles
  | Theme<VarGroup<{}>>
  | Readonly<[CompiledStyles, InlineStyles]>
>;

const classNameOf = (...styles: ReadonlyArray<StyleArg>) => stylex.props(...styles).className ?? "";

export const SigningMount = Mount.make("SigningMount", { args: {} }, (element: HTMLElement) =>
  Effect.scoped(
    Effect.gen(function* () {
      const clientContext = yield* Layer.build(
        localClientLayer(
          () => new Worker(new URL("./compose-worker.ts", import.meta.url), { type: "module" }),
        ),
      );
      const runtimeContext = yield* Effect.context<never>();
      const context = Context.merge(runtimeContext, clientContext);
      const cleanup = yield* Effect.sync(() => {
        const form = element.querySelector("form");
        const pfx = element.querySelector<HTMLInputElement>("[name=pfx]");
        const password = element.querySelector<HTMLInputElement>("[name=password]");
        const pdf = element.querySelector<HTMLInputElement>("[name=pdf]");
        const cancel = element.querySelector<HTMLButtonElement>("[data-cancel]");
        const status = element.querySelector<HTMLElement>("[data-status]");
        const progress = element.querySelector<HTMLElement>("[data-progress]");
        const downloads = element.querySelector<HTMLElement>("[data-downloads]");
        const preview = element.querySelector<HTMLElement>("[data-preview]");
        const previous = element.querySelector<HTMLButtonElement>("[data-previous]");
        const next = element.querySelector<HTMLButtonElement>("[data-next]");
        const auto = element.querySelector<HTMLButtonElement>("[data-auto]");
        const title = element.querySelector<HTMLInputElement>("[name=stampTitle]");
        const identity = element.querySelector<HTMLButtonElement>("[data-stamp-identity]");
        const date = element.querySelector<HTMLButtonElement>("[data-stamp-date]");
        const loadIdentity = element.querySelector<HTMLButtonElement>("[data-load-identity]");
        const identityStatus = element.querySelector<HTMLElement>("[data-identity]");
        const bridgeDrop = (input: HTMLInputElement | null) => {
          const zone = input?.closest("label");
          if (input == null || zone == null) return () => undefined;
          const onDrop = (event: DragEvent) => {
            const dropped = event.dataTransfer?.files;
            if (dropped === undefined || dropped.length === 0) return;
            const current = input.files;
            const same =
              current !== null &&
              current.length === dropped.length &&
              Array.from(dropped).every((file, index) => file === current.item(index));
            if (same) return;
            const transfer = new DataTransfer();
            for (const file of Array.from(dropped)) transfer.items.add(file);
            input.files = transfer.files;
            input.dispatchEvent(new Event("change", { bubbles: true }));
          };
          zone.addEventListener("drop", onDrop);
          return () => zone.removeEventListener("drop", onDrop);
        };
        const unbridgePfx = bridgeDrop(pfx);
        const unbridgePdf = bridgeDrop(pdf);
        const message = (error: unknown) =>
          error instanceof LocalError ? describeError(error) : unexpectedMessage;
        let closed = false;
        let controlsLocked = false;
        let cancelling = false;
        let active: Fiber.Fiber<unknown, unknown> | undefined;
        let session: A1SessionInfo | undefined;
        let sessionFile: File | undefined;
        const fibers = new Set<Fiber.Fiber<unknown, unknown>>();
        const urls = new Set<string>();
        const previewUrls = new Set<string>();
        const visualUrls = new Set<string>();
        let visualGeneration = 0;
        let visualFiber: Fiber.Fiber<unknown, unknown> | undefined;
        let visualReady = false;
        let previewGeneration = 0;
        let previewFiber: Fiber.Fiber<unknown, unknown> | undefined;
        let selectedPage = 0;
        let selectedDocument = 0;
        let entries: Array<Entry> = [];
        const client = Context.get(context, LocalClient);
        const clearPreview = () => {
          for (const url of previewUrls) URL.revokeObjectURL(url);
          previewUrls.clear();
          preview?.replaceChildren();
          for (const entry of entries)
            Effect.runForkWith(context)(client.releaseDocument(entry.revision.handle)); // [allow-run: preview teardown runs inside DOM event handlers]
          entries = [];
        };
        const appearanceLines = () => {
          if (session === undefined) return [];
          const stampTitle = title?.value.trim() || "ASSINADO DIGITALMENTE";
          const includeIdentity = identity?.getAttribute("aria-checked") === "true";
          const includeDate = date?.getAttribute("aria-checked") === "true";
          const lines = [stampTitle];
          if (includeIdentity) {
            lines.push(session.profile.subjectName);
            lines.push("Certificado ICP-Brasil (A1)");
          }
          if (includeDate) lines.push(new Date().toLocaleString("pt-BR"));
          lines.push("Confira em validar.iti.gov.br");
          return lines.slice(0, 12);
        };
        const displayPlacement = (entry: Entry) => {
          if (entry.field === undefined) return undefined;
          if (entry.field.kind === "create")
            return { page: entry.field.page, rect: entry.field.rect };
          const widget = unsignedWidgets.get(entry.field.name);
          return widget;
        };
        const unsignedWidgets = new Map<
          string,
          { page: number; rect: readonly [number, number, number, number] }
        >();
        const drawPreview = () => {
          if (preview === null) return;
          const focused = preview.querySelector(".signing-page") === document.activeElement;
          preview.replaceChildren();
          const entry = entries[selectedDocument];
          const image = entry?.visualImages?.[selectedPage] ?? entry?.images[selectedPage];
          const box = entry?.inspection.pages[selectedPage]?.mediaBox;
          if (entry === undefined || box === undefined || image === undefined) return;
          const pageWidth = box[2] - box[0];
          const pageHeight = box[3] - box[1];
          const select = document.createElement("select");
          select.setAttribute("aria-label", "Documento");
          entries.forEach((item, index) => {
            const option = document.createElement("option");
            option.value = String(index);
            option.textContent = item.file.name;
            option.selected = index === selectedDocument;
            select.append(option);
          });
          select.disabled = controlsLocked || cancelling;
          select.addEventListener("change", () => {
            if (controlsLocked || cancelling) return;
            selectedDocument = Number(select.value);
            selectedPage = displayPlacement(entries[selectedDocument])?.page ?? 0;
            drawPreview();
          });
          const bar = document.createElement("div");
          bar.className = classNameOf(signing.previewBar);
          const label = document.createElement("p");
          label.className = classNameOf(signing.previewLabel);
          label.textContent = `${"Página"} ${selectedPage + 1} / ${entry.inspection.pageCount}`;
          const canvas = document.createElement("div");
          canvas.className = `signing-page ${classNameOf(signing.documentPage)}`;
          canvas.tabIndex = 0;
          canvas.setAttribute("role", "button");
          canvas.setAttribute(
            "aria-label",
            `Posicionar assinatura, ${label.textContent}. Use Enter ou Espaço para posicionar e as setas para mover.`,
          );
          canvas.setAttribute("aria-disabled", String(controlsLocked || cancelling));
          const img = document.createElement("img");
          img.src = image;
          img.alt = `${entry.file.name}, ${label.textContent}`;
          img.className = classNameOf(signing.pageImage);
          canvas.append(img);
          const placement = displayPlacement(entry);
          if (placement !== undefined && placement.page === selectedPage) {
            const marker = document.createElement("div");
            marker.className = `signing-rectangle ${classNameOf(signing.rectangle)}`;
            marker.style.left = `${((placement.rect[0] - box[0]) / pageWidth) * 100}%`;
            marker.style.top = `${((box[3] - placement.rect[3]) / pageHeight) * 100}%`;
            marker.style.width = `${((placement.rect[2] - placement.rect[0]) / pageWidth) * 100}%`;
            marker.style.height = `${((placement.rect[3] - placement.rect[1]) / pageHeight) * 100}%`;
            marker.setAttribute("aria-label", "Posição da assinatura");
            canvas.append(marker);
          }
          const place = (fractionX: number, fractionY: number) => {
            if (controlsLocked || cancelling) return;
            const viewport = entry.viewports[selectedPage];
            if (viewport === undefined) return;
            const matrix = new DOMMatrixReadOnly([...viewport.transform]).inverse();
            const center = matrix.transformPoint({
              x: fractionX * viewport.width,
              y: fractionY * viewport.height,
            });
            const width = Math.min(320, pageWidth);
            const height = Math.min(128, pageHeight);
            const x0 = Math.max(box[0], Math.min(box[2] - width, center.x - width / 2));
            const y0 = Math.max(box[1], Math.min(box[3] - height, center.y - height / 2));
            entry.field = {
              kind: "create",
              name: "SignatureKit",
              page: selectedPage,
              rect: [x0, y0, x0 + width, y0 + height],
            };
            entry.preparationId = undefined;
            captureDocsEvent("pdf_signer_signature_placed", {
              document_count: entries.length,
              placed_count: entries.filter((item) => item.field !== undefined).length,
            });
            refreshVisual();
            drawPreview();
          };
          canvas.addEventListener("click", (event) => {
            const bounds = canvas.getBoundingClientRect();
            place(
              (event.clientX - bounds.left) / bounds.width,
              (event.clientY - bounds.top) / bounds.height,
            );
          });
          canvas.addEventListener("keydown", (event) => {
            if (controlsLocked || cancelling) return;
            const currentRect =
              placement !== undefined && placement.page === selectedPage
                ? placement.rect
                : undefined;
            const viewport = entry.viewports[selectedPage];
            if (viewport === undefined) return;
            const matrix = new DOMMatrixReadOnly([...viewport.transform]);
            const fraction = (() => {
              if (currentRect === undefined) return { x: 0.5, y: 0.5 };
              const centerX = (currentRect[0] + currentRect[2]) / 2;
              const centerY = (currentRect[1] + currentRect[3]) / 2;
              const projected = matrix.transformPoint({ x: centerX, y: centerY });
              return { x: projected.x / viewport.width, y: projected.y / viewport.height };
            })();
            switch (event.key) {
              case "Enter":
              case " ":
                event.preventDefault();
                place(fraction.x, fraction.y);
                break;
              case "ArrowLeft":
              case "ArrowRight":
                event.preventDefault();
                place(fraction.x + (event.key === "ArrowLeft" ? -0.02 : 0.02), fraction.y);
                break;
              case "ArrowUp":
              case "ArrowDown":
                event.preventDefault();
                place(fraction.x, fraction.y + (event.key === "ArrowUp" ? -0.02 : 0.02));
                break;
            }
          });
          const remove = document.createElement("button");
          remove.type = "button";
          remove.disabled = controlsLocked || cancelling;
          remove.textContent = "Remover documento";
          remove.addEventListener("click", () => {
            if (controlsLocked || cancelling || pdf === null) return;
            const remaining = new DataTransfer();
            Array.from(pdf.files ?? []).forEach((file, index) => {
              if (index !== selectedDocument) remaining.items.add(file);
            });
            pdf.files = remaining.files;
            captureDocsEvent("pdf_signer_document_removed", {
              remaining_count: remaining.files.length,
            });
            loadPreview();
          });
          select.className = classNameOf(signing.control, signing.previewSelect);
          remove.className = classNameOf(shell.ghost);
          bar.append(select, label, remove);
          preview.append(bar, canvas);
          if (focused) canvas.focus();
        };
        const say = (text: string) => {
          if (!closed && status !== null) status.textContent = text;
        };
        const run = <A, E>(effect: Effect.Effect<A, E, LocalClient>) => {
          const fiber = Effect.runForkWith(context)(effect); // [allow-run: DOM event handlers must launch effects outside Effect evaluation]
          fibers.add(fiber);
          Effect.runForkWith(context)(
            // [allow-run: DOM event handlers must launch effects outside Effect evaluation]
            Fiber.await(fiber).pipe(Effect.map(() => fibers.delete(fiber))),
          );
          return fiber;
        };
        const renderPages = (
          revision: RevisionRef,
          staged: { urls: Set<string>; accepted: boolean },
        ) =>
          Effect.gen(function* () {
            const inspection = yield* client.inspectPdf(revision.handle);
            const rendered = yield* Effect.forEach(inspection.pages, (_, pageIndex) =>
              Effect.gen(function* () {
                const canvas = new OffscreenCanvas(1, 1);
                const viewport = yield* paintPage(canvas, {
                  handle: revision.handle,
                  pageIndex,
                  scale: renderScale,
                });
                const blob = yield* Effect.tryPromise({
                  try: () => canvas.convertToBlob({ type: "image/png" }),
                  catch: () => new LocalError({ code: "canvasUnavailable" }),
                });
                const url = yield* Effect.sync(() => {
                  const created = URL.createObjectURL(blob);
                  staged.urls.add(created);
                  return created;
                });
                return { url, viewport };
              }),
            );
            return {
              inspection,
              images: rendered.map((item) => item.url),
              viewports: rendered.map((item) => item.viewport),
            };
          });
        const loadPreview = () => {
          if (controlsLocked || cancelling) return;
          invalidateVisual();
          const generation = ++previewGeneration;
          if (previewFiber !== undefined) run(Fiber.interrupt(previewFiber));
          const previousEntries = entries;
          clearPreview();
          unsignedWidgets.clear();
          selectedDocument = 0;
          selectedPage = 0;
          const files = pdf?.files == null ? [] : Array.from(pdf.files);
          captureDocsEvent("pdf_signer_pdfs_selected", { document_count: files.length });
          if (files.length === 0 || files.length > 100) return;
          previewFiber = run(
            Effect.scoped(
              Effect.gen(function* () {
                const staged = yield* Effect.acquireRelease(
                  Effect.sync(() => ({ urls: new Set<string>(), accepted: false })),
                  (state) =>
                    Effect.sync(() => {
                      if (!state.accepted) for (const url of state.urls) URL.revokeObjectURL(url);
                    }),
                );
                const loaded = yield* Effect.forEach(files, (file) =>
                  Effect.gen(function* () {
                    const bytes = yield* Effect.tryPromise({
                      try: async () => new Uint8Array(await file.arrayBuffer()),
                      catch: () => new LocalError({ code: "pdfReadFailed" }),
                    });
                    const revision = yield* client.openDocument(bytes);
                    const painted = yield* renderPages(revision, staged);
                    const fields = yield* client
                      .pdfSignatureFields(revision)
                      .pipe(
                        Effect.catch(() =>
                          Effect.succeed({ fields: [], docMdp: undefined, revisions: [] }),
                        ),
                      );
                    return { file, revision, fields, ...painted };
                  }),
                );
                yield* Effect.sync(() => {
                  if (closed || generation !== previewGeneration) return;
                  entries = loaded.map((item) => {
                    const previous = previousEntries.find((entry) => entry.file === item.file);
                    const unsigned = item.fields.fields.find(
                      (field) =>
                        !field.signed && field.widgets.some((widget) => widget.rect !== undefined),
                    );
                    const widget = unsigned?.widgets.find(
                      (candidate) => candidate.rect !== undefined,
                    );
                    if (
                      unsigned !== undefined &&
                      widget?.page !== undefined &&
                      widget.rect !== undefined
                    )
                      unsignedWidgets.set(unsigned.name, { page: widget.page, rect: widget.rect });
                    return {
                      file: item.file,
                      revision: item.revision,
                      inspection: item.inspection,
                      viewports: item.viewports,
                      images: item.images,
                      field:
                        previous?.field ??
                        (unsigned !== undefined
                          ? { kind: "existing", name: unsigned.name }
                          : undefined),
                      preparationId: undefined,
                    };
                  });
                  for (const url of staged.urls) previewUrls.add(url);
                  staged.accepted = true;
                  captureDocsEvent("pdf_signer_pdfs_loaded", {
                    failed_count: 0,
                    loaded_count: entries.length,
                    selected_count: files.length,
                  });
                  selectedPage = entries.length > 0 ? (displayPlacement(entries[0])?.page ?? 0) : 0;
                  refreshVisual();
                  drawPreview();
                  if (
                    element.getAttribute("data-signing-mode") === "rapida" &&
                    entries.some((entry) => entry.field === undefined)
                  )
                    placeAutomatically();
                });
              }),
            ).pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  if (generation === previewGeneration) {
                    captureDocsEvent("pdf_signer_pdfs_loaded", {
                      failed_count: files.length,
                      loaded_count: 0,
                      selected_count: files.length,
                    });
                    say(message(error));
                  }
                }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (generation === previewGeneration) previewFiber = undefined;
                }),
              ),
            ),
          );
        };
        const showPrevious = () => {
          if (controlsLocked || cancelling) return;
          selectedPage = Math.max(0, selectedPage - 1);
          drawPreview();
        };
        const showNext = () => {
          if (controlsLocked || cancelling) return;
          selectedPage = Math.min(
            (entries[selectedDocument]?.inspection.pageCount ?? 1) - 1,
            selectedPage + 1,
          );
          drawPreview();
        };
        const certificateSelected = () => {
          if (controlsLocked || cancelling) return;
          session = undefined;
          sessionFile = undefined;
          if (identityStatus !== null) identityStatus.textContent = "";
          invalidateVisual();
          drawPreview();
          if (pfx?.files?.item(0) != null) captureDocsEvent("pdf_signer_certificate_selected");
        };
        const defaultField = (entry: Entry, index: number): SigningField | undefined => {
          const pageIndex = entry.inspection.pageCount - 1;
          const box = entry.inspection.pages[pageIndex]?.mediaBox;
          if (box === undefined) return undefined;
          const pageWidth = box[2] - box[0];
          const pageHeight = box[3] - box[1];
          const width = Math.min(320, pageWidth);
          const height = Math.min(128, pageHeight);
          const x0 = box[0] + (pageWidth - width) / 2;
          const y0 = box[1] + Math.min(72, Math.max(0, pageHeight - height));
          return {
            kind: "create",
            name: "SignatureKit",
            page: pageIndex,
            rect: [x0, y0, x0 + width, y0 + height],
          };
        };
        const placeAutomatically = () => {
          if (controlsLocked || cancelling || entries.length === 0) return;
          const current = entries;
          captureDocsEvent("pdf_signer_auto_place_started", {
            document_count: current.length,
            unplaced_count: current.filter((entry) => entry.field === undefined).length,
          });
          for (const [index, entry] of current.entries()) {
            if (entry.field !== undefined) continue;
            const fallback = defaultField(entry, index);
            if (fallback !== undefined) entry.field = fallback;
          }
          captureDocsEvent("pdf_signer_auto_place_completed", {
            placed_count: current.filter((entry) => entry.field !== undefined).length,
            total_count: current.length,
          });
          selectedPage = displayPlacement(current[selectedDocument])?.page ?? 0;
          refreshVisual();
          drawPreview();
        };
        const invalidateVisual = () => {
          visualGeneration++;
          visualReady = false;
          if (visualFiber !== undefined) run(Fiber.interrupt(visualFiber));
          visualFiber = undefined;
          for (const url of visualUrls) URL.revokeObjectURL(url);
          visualUrls.clear();
          for (const entry of entries) {
            delete entry.visualImages;
            entry.preparationId = undefined;
          }
          if (preview !== null) preview.dataset.visualReady = "false";
        };
        const refreshVisual = () => {
          invalidateVisual();
          const currentSession = session;
          const current = entries;
          if (
            currentSession === undefined ||
            current.length === 0 ||
            current.some((entry) => entry.field === undefined)
          )
            return;
          const generation = visualGeneration;
          const lines = appearanceLines();
          visualFiber = run(
            Effect.scoped(
              Effect.gen(function* () {
                const staged = yield* Effect.acquireRelease(
                  Effect.sync(() => ({ urls: new Set<string>(), accepted: false })),
                  (state) =>
                    Effect.sync(() => {
                      if (!state.accepted) for (const url of state.urls) URL.revokeObjectURL(url);
                    }),
                );
                const rendered = yield* Effect.forEach(current, (entry) =>
                  Effect.gen(function* () {
                    if (entry.field === undefined)
                      return yield* new LocalError({ code: "fieldNotFound" });
                    const options: PdfPrepareOptions = {
                      session: {
                        sessionId: currentSession.sessionId,
                        generation: currentSession.generation,
                      },
                      field: entry.field,
                      appearance: { kind: "visible", lines },
                      policy: "cades",
                    };
                    const preparation = yield* client.preparePdf(entry.revision, options);
                    const painted = yield* renderPages(preparation.previewRevision, staged);
                    return { entry, preparation, images: painted.images };
                  }),
                );
                yield* Effect.sync(() => {
                  if (
                    closed ||
                    generation !== visualGeneration ||
                    entries !== current ||
                    session !== currentSession
                  )
                    return;
                  for (const item of rendered) {
                    item.entry.visualImages = item.images;
                    item.entry.preparationId = item.preparation.preparationId;
                  }
                  for (const url of staged.urls) visualUrls.add(url);
                  staged.accepted = true;
                  visualReady = true;
                  if (preview !== null) preview.dataset.visualReady = "true";
                  say("Prévia pronta.");
                  drawPreview();
                });
              }),
            ).pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  if (generation === visualGeneration && !closed) say(message(error));
                }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (generation === visualGeneration) visualFiber = undefined;
                }),
              ),
            ),
          );
        };
        const optionsChanged = () => {
          if (!controlsLocked && !cancelling) {
            refreshVisual();
            drawPreview();
          }
        };
        const readIdentity = () => {
          if (controlsLocked || cancelling) return;
          const file = pfx?.files?.item(0);
          const secret = password?.value ?? "";
          if (file == null || secret.length === 0) {
            say("Escolha o certificado e digite a senha.");
            return;
          }
          setLocked(true);
          session = undefined;
          sessionFile = undefined;
          if (identityStatus !== null) identityStatus.textContent = "";
          invalidateVisual();
          drawPreview();
          captureDocsEvent("pdf_signer_certificate_profile_started");
          say("Carregando certificado…");
          run(
            Effect.gen(function* () {
              const bytes = yield* Effect.tryPromise({
                try: async () => new Uint8Array(await file.arrayBuffer()),
                catch: () => new LocalError({ code: "invalidPkcs12" }),
              }).pipe(
                Effect.tapError(() =>
                  Effect.sync(() =>
                    captureDocsEvent("pdf_signer_certificate_failed", { phase: "read_file" }),
                  ),
                ),
              );
              captureDocsEvent("pdf_signer_certificate_loaded");
              return yield* client.openA1({
                pfx: Redacted.make(bytes),
                password: Redacted.make(secret),
              });
            }).pipe(
              Effect.tap((opened) =>
                Effect.sync(() => {
                  if (closed) return;
                  session = opened;
                  sessionFile = file;
                  if (identityStatus !== null)
                    identityStatus.textContent = opened.profile.subjectName;
                  captureDocsEvent("pdf_signer_certificate_profile_loaded");
                  say("Certificado carregado.");
                  refreshVisual();
                  drawPreview();
                }),
              ),
              Effect.catch((error) =>
                Effect.sync(() => {
                  captureDocsEvent("pdf_signer_certificate_profile_failed");
                  say(message(error));
                }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (!closed) setLocked(false);
                }),
              ),
            ),
          );
        };
        const setLocked = (locked: boolean) => {
          controlsLocked = locked;
          if (cancel !== null) cancel.hidden = !locked;
          form
            ?.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>(
              "input, button, select",
            )
            .forEach((control) => {
              if (control !== cancel) control.disabled = locked;
            });
          for (const group of form?.querySelectorAll<HTMLFieldSetElement>("fieldset") ?? [])
            group.inert = locked && (cancel === null || !group.contains(cancel));
          if (preview !== null) preview.inert = locked;
          preview?.querySelector(".signing-page")?.setAttribute("aria-disabled", String(locked));
        };
        const submit = (event: Event) => {
          event.preventDefault();
          const certificate = pfx?.files?.item(0);
          const files = pdf?.files != null ? Array.from(pdf.files) : [];
          const secret = password?.value ?? "";
          if (certificate == null || files.length === 0 || files.length > 100) {
            captureDocsEvent("pdf_signer_sign_blocked", {
              reason: certificate == null ? "missing_certificate" : "no_signature_placement",
            });
            say("Escolha o certificado, digite a senha e adicione de 1 a 100 PDFs.");
            return;
          }
          if (controlsLocked || cancelling) return;
          const ready =
            session !== undefined &&
            sessionFile === certificate &&
            visualReady &&
            entries.length === files.length &&
            entries.every(
              (entry, index) =>
                entry.file === files[index] &&
                entry.field !== undefined &&
                entry.preparationId !== undefined,
            );
          if (
            !ready &&
            element.getAttribute("data-signing-mode") === "rapida" &&
            entries.length === files.length &&
            entries.some((entry) => entry.field === undefined)
          ) {
            placeAutomatically();
            say("Assinatura posicionada automaticamente. Confira e clique em Assinar.");
            return;
          }
          if (!ready) {
            captureDocsEvent("pdf_signer_sign_blocked", { reason: "no_signature_placement" });
            const hasPositions =
              entries.length === files.length &&
              entries.every((entry) => entry.field !== undefined);
            say(
              session === undefined || sessionFile !== certificate
                ? "Clique em Carregar para ler o certificado."
                : hasPositions && !visualReady
                  ? "Aguarde a prévia da assinatura."
                  : "Aguarde o carregamento dos PDFs e posicione a assinatura em cada um.",
            );
            return;
          }
          const currentSession = session;
          if (currentSession === undefined) return;
          setLocked(true);
          captureDocsEvent("pdf_signer_sign_started", { document_count: files.length });
          if (password !== null) password.value = "";
          for (const url of urls) URL.revokeObjectURL(url);
          urls.clear();
          downloads?.replaceChildren();
          const current = entries;
          say("Assinando documentos…");
          active = run(
            Effect.gen(function* () {
              const results = yield* Effect.forEach(
                current,
                (entry, index) =>
                  Effect.gen(function* () {
                    if (entry.preparationId === undefined)
                      return yield* new LocalError({ code: "preparationUnknown" });
                    const receipt = yield* client.confirmPdf(entry.preparationId);
                    const bytes = yield* client.exportDocument(receipt.signedRevision.handle);
                    if (status !== null) {
                      status.dataset.total = String(current.length);
                      status.dataset.completed = String(index + 1);
                    }
                    if (progress !== null) {
                      progress.hidden = false;
                      progress.dataset.state =
                        index + 1 === current.length ? "complete" : "loading";
                      delete progress.dataset.indeterminate;
                      progress.setAttribute("aria-valuemin", "0");
                      progress.textContent = `${index + 1} / ${current.length}`;
                      progress.setAttribute("aria-valuemax", String(current.length));
                      progress.setAttribute("aria-valuenow", String(index + 1));
                    }
                    return bytes;
                  }).pipe(Effect.result),
                { concurrency: 1 },
              );
              captureDocsEvent("pdf_signer_sign_completed", {
                attempted_count: results.length,
                failed_count: results.filter((item) => Result.isFailure(item)).length,
                signed_count: results.filter((item) => Result.isSuccess(item)).length,
              });
              if (!closed && downloads !== null)
                for (const [index, result] of results.entries()) {
                  if (Result.isSuccess(result)) {
                    const url = URL.createObjectURL(
                      new Blob([new Uint8Array(result.success)], { type: "application/pdf" }),
                    );
                    urls.add(url);
                    const link = document.createElement("a");
                    link.className = classNameOf(signing.download);
                    link.href = url;
                    link.download = `${"assinado"}-${files[index]?.name ?? "document.pdf"}`;
                    link.textContent = link.download;
                    link.addEventListener("click", () =>
                      captureDocsEvent("pdf_signer_signed_pdf_downloaded", { document_count: 1 }),
                    );
                    downloads.append(link, document.createElement("br"));
                  } else {
                    const failure = document.createElement("p");
                    failure.textContent = `${files[index]?.name ?? String(index)}: ${message(result.failure)}`;
                    downloads.append(failure);
                  }
                }
              say(
                results.some((item) => Result.isFailure(item))
                  ? "Alguns PDFs não puderam ser assinados. Veja o motivo de cada um na lista."
                  : "Assinatura concluída.",
              );
            }).pipe(
              Effect.ensuring(
                Effect.gen(function* () {
                  yield* client.closeA1().pipe(Effect.ignore);
                  active = undefined;
                  if (!cancelling) setLocked(false);
                }),
              ),
              Effect.catch((error) =>
                Effect.sync(() => {
                  captureDocsEvent("pdf_signer_sign_failed", {
                    attempted_count: files.length,
                    phase: "sign_batch",
                    prepared_count: 0,
                  });
                  say(message(error));
                }),
              ),
            ),
          );
        };
        const stop = () => {
          if (!controlsLocked || cancelling || active === undefined) return;
          cancelling = true;
          say("Cancelando…");
          const current = active;
          run(
            Fiber.interrupt(current).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  cancelling = false;
                  setLocked(false);
                  say("Assinatura cancelada.");
                }),
              ),
            ),
          );
        };
        loadIdentity?.addEventListener("click", readIdentity);
        for (const control of [title, identity, date]) {
          control?.addEventListener("input", optionsChanged);
          control?.addEventListener("change", optionsChanged);
        }
        const invalidateToggle = () => {
          if (!controlsLocked && !cancelling) invalidateVisual();
        };
        const invalidateToggleKey = (event: KeyboardEvent) => {
          if (event.key === " ") invalidateToggle();
        };
        const toggles = element.querySelectorAll<HTMLElement>(".signing-toggle");
        for (const toggle of toggles) {
          toggle.addEventListener("click", invalidateToggle, true);
          toggle.addEventListener("keyup", invalidateToggleKey, true);
        }
        const toggleObserver = new MutationObserver(optionsChanged);
        for (const control of [identity, date]) {
          if (control !== null)
            toggleObserver.observe(control, {
              attributes: true,
              attributeFilter: ["aria-checked"],
            });
        }
        pfx?.addEventListener("change", certificateSelected);
        pdf?.addEventListener("change", loadPreview);
        if ((pfx?.files?.length ?? 0) > 0) certificateSelected();
        if ((pdf?.files?.length ?? 0) > 0) loadPreview();
        element.setAttribute("data-signing-ready", "true");
        previous?.addEventListener("click", showPrevious);
        next?.addEventListener("click", showNext);
        auto?.addEventListener("click", placeAutomatically);
        form?.addEventListener("submit", submit);
        cancel?.addEventListener("click", stop);
        const cleanup = () => {
          if (closed) return;
          closed = true;
          toggleObserver.disconnect();
          for (const toggle of toggles) {
            toggle.removeEventListener("click", invalidateToggle, true);
            toggle.removeEventListener("keyup", invalidateToggleKey, true);
          }
          previewGeneration++;
          invalidateVisual();
          session = undefined;
          sessionFile = undefined;
          if (password !== null) password.value = "";
          clearPreview();
          loadIdentity?.removeEventListener("click", readIdentity);
          for (const control of [title, identity, date]) {
            control?.removeEventListener("input", optionsChanged);
            control?.removeEventListener("change", optionsChanged);
          }
          pfx?.removeEventListener("change", certificateSelected);
          pdf?.removeEventListener("change", loadPreview);
          previous?.removeEventListener("click", showPrevious);
          next?.removeEventListener("click", showNext);
          auto?.removeEventListener("click", placeAutomatically);
          form?.removeEventListener("submit", submit);
          cancel?.removeEventListener("click", stop);
          unbridgePfx();
          unbridgePdf();
          for (const fiber of fibers) Effect.runForkWith(context)(Fiber.interrupt(fiber)); // [allow-run: cleanup runs outside Effect evaluation]
          for (const url of urls) URL.revokeObjectURL(url);
          urls.clear();
        };
        return cleanup;
      });
      return yield* Effect.never.pipe(Effect.ensuring(Effect.sync(cleanup)));
    }),
  ).pipe(Effect.catch(() => Effect.succeed({ _tag: "SigningMounted" }))),
);
