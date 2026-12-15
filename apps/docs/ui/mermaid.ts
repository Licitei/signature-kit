import { Component, Mount, type View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { Context, Effect, Layer, Ref } from "effect";
import type { Scope } from "effect";

export class MermaidIds extends Context.Service<MermaidIds, Ref.Ref<number>>()("docs/MermaidIds") {
  static readonly layer = Layer.effect(MermaidIds, Ref.make(0));
}

const renderFailed = (node: HTMLElement) =>
  Effect.sync(() => {
    node.setAttribute("data-mermaid-state", "error");
    node.setAttribute("aria-busy", "false");
    node.setAttribute("aria-label", "Diagram could not be rendered; source follows");
  });

export const MermaidMount = Mount.make("MermaidMount", { args: {} }, (node: HTMLElement) =>
  Effect.gen(function* () {
    const source = node.querySelector("code")?.textContent ?? "";
    const workspace = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const element = document.createElement("div");
        element.setAttribute("data-mermaid-workspace", "");
        element.style.position = "absolute";
        element.style.visibility = "hidden";
        node.append(element);
        return element;
      }),
      (element) => Effect.sync(() => element.remove()),
    );
    const ids = yield* MermaidIds;
    const id = `mermaid-${yield* Ref.updateAndGet(ids, (current) => current + 1)}`;
    const { default: mermaid } = yield* Effect.promise(() => import("mermaid"));
    yield* Effect.sync(() => {
      node.setAttribute("data-mermaid-state", "rendering");
      node.setAttribute("aria-busy", "true");
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
    });
    const { svg } = yield* Effect.promise(() => mermaid.render(id, source, workspace));
    yield* Effect.sync(() => {
      workspace.remove();
      const output = node.querySelector("[data-mermaid-output]");
      const fallback = node.querySelector("[data-mermaid-fallback]");
      if (output === null || fallback === null) return;
      output.innerHTML = svg;
      fallback.remove();
      node.setAttribute("data-mermaid-state", "ready");
      node.setAttribute("aria-busy", "false");
    });
  }).pipe(
    Effect.catchDefect(() => renderFailed(node)),
    Effect.as(Component.noop),
  ),
);

export const mermaidView = <Msg>(
  h: Html.H<Msg>,
  source: string,
  meta?: string | null,
): View.Input<Msg, Scope.Scope | MermaidIds> =>
  h.div
    .onMount(MermaidMount({}))
    .attr("data-mermaid-state", "rendering")
    .attr("aria-busy", "true")
    .children(
      meta != null && meta.length > 0 ? h.p.children(meta) : null,
      h.div.attr("data-mermaid-output", ""),
      h.div
        .attr("data-mermaid-fallback", "")
        .children(h.pre.children(h.code.class("language-mermaid").children(source))),
    );
