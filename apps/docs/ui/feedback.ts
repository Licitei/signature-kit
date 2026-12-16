import { Duration, Effect } from "effect";

const selectedBlocks = new WeakMap<Document, { blockId: string; blockBody: string }>();
const selectionOwners = new WeakMap<Document, () => void>();
const feedbackOrigins = new WeakMap<Document, string>();

export const installFeedbackSelection = (document: Document, endpointOrigin = ""): (() => void) => {
  const existing = selectionOwners.get(document);
  if (existing !== undefined) return existing;
  const remember = () => {
    const selection = document.getSelection();
    const article = document.querySelector<HTMLElement>("[data-feedback-content]");
    if (selection === null || selection.isCollapsed || article === null) return;
    const blocks = [...article.querySelectorAll("p,li,pre,blockquote,h2,h3,h4")];
    const block =
      blocks.find((element) => element === selection.anchorNode) ??
      selection.anchorNode?.parentElement?.closest("p,li,pre,blockquote,h2,h3,h4");
    if (
      block != null &&
      article.contains(block) &&
      selection.focusNode !== null &&
      block.contains(selection.focusNode)
    )
      selectedBlocks.set(document, {
        blockId: block.id || `block-${blocks.indexOf(block)}`,
        blockBody: (block.textContent ?? "").slice(0, 2000),
      });
    else if (
      document.activeElement?.closest("section")?.querySelector("[data-feedback-message]") == null
    )
      selectedBlocks.delete(document);
  };
  const onPageHide = (event: PageTransitionEvent) => {
    if (!event.persisted) dispose();
  };
  const dispose = () => {
    document.removeEventListener("selectionchange", remember);
    document.defaultView?.removeEventListener("pagehide", onPageHide);
    selectedBlocks.delete(document);
    feedbackOrigins.delete(document);
    selectionOwners.delete(document);
  };
  feedbackOrigins.set(document, endpointOrigin);
  document.addEventListener("selectionchange", remember);
  document.defaultView?.addEventListener("pagehide", onPageHide);
  selectionOwners.set(document, dispose);
  return dispose;
};

const feedbackDeadline = Duration.seconds(15);

const postFeedback = (path: string, body: unknown) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(`${feedbackOrigins.get(document) ?? ""}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      await response.body?.cancel();
      return response.ok;
    },
    catch: () => "unavailable" as const,
  }).pipe(
    Effect.timeoutOrElse({
      duration: feedbackDeadline,
      orElse: () => Effect.fail("unavailable" as const),
    }),
    Effect.match({ onFailure: () => false, onSuccess: (ok) => ok }),
  );

export const submitFeedbackEffect = (route: string, opinion: "good" | "bad") =>
  Effect.gen(function* () {
    const input = document.querySelector<HTMLTextAreaElement>("[data-feedback-message]");
    return yield* postFeedback("/api/feedback/page", {
      route,
      opinion,
      message: input?.value ?? "",
    });
  });

export const submitTextFeedbackEffect = (route: string) =>
  Effect.gen(function* () {
    const block = selectedBlocks.get(document);
    const article = document.querySelector<HTMLElement>("[data-feedback-content]");
    if (block === undefined || article === null || !article.textContent?.includes(block.blockBody))
      return false;
    const input = document.querySelector<HTMLTextAreaElement>("[data-feedback-message]");
    return yield* postFeedback("/api/feedback/text", {
      route,
      blockId: block.blockId,
      blockBody: block.blockBody,
      message: input?.value ?? "",
    });
  });
