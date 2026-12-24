import { Effect } from "effect";
import { composeDecoded } from "./compose-decoded.js";
import type { ComposeFont, ComposeOptions } from "./composition/schemas.js";
import { fontKey } from "./contracts/fonts.js";
import type { PdfComposeDocumentInput } from "./contracts/rpc.js";
import { markdownNodes } from "./markdown.js";
import { Letterhead, letterheadTheme } from "./pdf-letterheads.js";
import { RubricStrip, rubricSource, SignaturePanel, stampSource } from "./pdf-stamps.js";
import { renderView } from "./pdf-ui.js";
import { stampConfig } from "./stamp.js";
import * as Traced from "./tracing.js";

export const composeDocumentInput = Effect.fn(function* (
  input: PdfComposeDocumentInput,
  registered: ReadonlyArray<ComposeFont>,
) {
  const inline = "pages" in input ? undefined : input.options;
  const options: ComposeOptions =
    registered.length === 0
      ? { ...inline }
      : {
          ...inline,
          fonts: Array.from(
            new Map(
              [...registered, ...(inline?.fonts ?? [])].map(
                (font) => [fontKey(font), font] as const,
              ),
            ).values(),
          ),
        };
  if ("pages" in input) return yield* composeDecoded(input, options, "document");
  if ("document" in input) return yield* composeDecoded(input.document, options, "document");
  const { markdown, letterhead, signatories = [], stampPreview } = input;
  const nodes = yield* markdownNodes(markdown);
  const preview =
    stampPreview === undefined
      ? undefined
      : {
          ...stampPreview,
          stamp: stampSource(stampConfig(stampPreview.stamp)),
          rubric: rubricSource(stampConfig(stampPreview.stamp)),
        };
  const document = yield* renderView((h) => {
    const body = h.fragment.nodes(nodes);
    const panel =
      signatories.length === 0 ? undefined : SignaturePanel(h, { signatories, preview });
    if (letterhead !== undefined)
      return Letterhead(h, { ...letterhead, signatories, preview }).children(body, panel);
    return h.page
      .margins(52)
      .children(
        signatories.length === 0
          ? undefined
          : h.footer.children(RubricStrip(h, signatories, {}, preview)),
        body,
        panel,
      );
  });
  const settings =
    letterhead?.brand === undefined
      ? options
      : { ...options, theme: letterheadTheme({ ...letterhead, theme: options.theme }) };
  return yield* composeDecoded(document, settings, "document");
}, Traced.withSpan("local.compose.input"));
