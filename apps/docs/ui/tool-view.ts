import { Component } from "@effect/ui";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Match, Schema } from "effect";
import { cx } from "./styles";
import { kit } from "./styles/tools";

export const ToolWidgetId = Schema.Literals([
  "verify",
  "certificate",
  "pdfcore",
  "compress",
  "split",
  "merge",
  "organize",
  "markdown",
  "letterhead",
  "badge",
  "jpg",
]);
export type ToolWidgetId = typeof ToolWidgetId.Type;

const VerifyTool = Component.lazy("VerifyTool", () =>
  import("./tools/verify").then((module) => module.VerifyTool),
);
const CertificateTool = Component.lazy("CertificateTool", () =>
  import("./tools/certificate").then((module) => module.CertificateTool),
);
const PdfCoreTool = Component.lazy("PdfCoreTool", () =>
  import("./tools/pdfcore").then((module) => module.PdfCoreTool),
);
const CompressTool = Component.lazy("CompressTool", () =>
  import("./tools/compress").then((module) => module.CompressTool),
);
const SplitTool = Component.lazy("SplitTool", () =>
  import("./tools/split").then((module) => module.SplitTool),
);
const MergeTool = Component.lazy("MergeTool", () =>
  import("./tools/merge").then((module) => module.MergeTool),
);
const OrganizeTool = Component.lazy("OrganizeTool", () =>
  import("./tools/organize").then((module) => module.OrganizeTool),
);
const MarkdownTool = Component.lazy("MarkdownTool", () =>
  import("./tools/markdown").then((module) => module.MarkdownTool),
);
const LetterheadTool = Component.lazy("LetterheadTool", () =>
  import("./tools/letterhead").then((module) => module.LetterheadTool),
);
const BadgeTool = Component.lazy("BadgeTool", () =>
  import("./tools/badge").then((module) => module.BadgeTool),
);
const ImagesTool = Component.lazy("ImagesTool", () =>
  import("./tools/images").then((module) => module.ImagesTool),
);

export const toolWidget = <Msg>(h: Html.H<Msg>, tool: ToolWidgetId): View.Input<Msg> => {
  const options = {
    key: tool,
    props: {},
    fallback: (result: Component.Lazy.Result) =>
      h.p
        .attr("class", cx(kit.status))
        .attr("data-tool-loading", tool)
        .children(
          result._tag === "Failure"
            ? "Não foi possível carregar a ferramenta. Recarregue a página."
            : "Carregando a ferramenta…",
        ),
  };
  return Match.value(tool).pipe(
    Match.when("verify", () => VerifyTool(h, options)),
    Match.when("certificate", () => CertificateTool(h, options)),
    Match.when("pdfcore", () => PdfCoreTool(h, options)),
    Match.when("compress", () => CompressTool(h, options)),
    Match.when("split", () => SplitTool(h, options)),
    Match.when("merge", () => MergeTool(h, options)),
    Match.when("organize", () => OrganizeTool(h, options)),
    Match.when("markdown", () => MarkdownTool(h, options)),
    Match.when("letterhead", () => LetterheadTool(h, options)),
    Match.when("badge", () => BadgeTool(h, options)),
    Match.when("jpg", () => ImagesTool(h, options)),
    Match.exhaustive,
  );
};
