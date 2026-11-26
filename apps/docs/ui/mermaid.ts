import { Component, Mount, type View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Effect } from "effect";

export const MermaidMount = Mount.make("MermaidMount", { args: {} }, (node: HTMLElement) =>
  Effect.gen(function* () {
    const resource = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const workspace = document.createElement("div");
        workspace.setAttribute("data-mermaid-workspace", "");
        workspace.style.position = "absolute";
        workspace.style.visibility = "hidden";
        node.append(workspace);
        return { workspace, active: true };
      }),
      (resource) =>
        Effect.sync(() => {
          resource.active = false;
          resource.workspace.remove();
        }),
    );
    const source = node.querySelector("code")?.textContent ?? "";
    yield* Effect.promise(() =>
      import("mermaid")
        .then(async ({ default: mermaid }) => {
          if (!resource.active) return;
          node.setAttribute("data-mermaid-state", "rendering");
          node.setAttribute("aria-busy", "true");
          mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
          const result = await mermaid.render(
            `mermaid-${crypto.randomUUID()}`,
            source,
            resource.workspace,
          );
          if (resource.active) {
            const output = node.querySelector("[data-mermaid-output]");
            const fallback = node.querySelector("[data-mermaid-fallback]");
            if (output !== null && fallback !== null) {
              output.innerHTML = result.svg;
              fallback.remove();
              node.setAttribute("data-mermaid-state", "ready");
              node.setAttribute("aria-busy", "false");
            }
          }
        })
        .then(
          () => resource.workspace.remove(),
          () => {
            resource.workspace.remove();
            if (resource.active) {
              node.setAttribute("data-mermaid-state", "error");
              node.setAttribute("aria-busy", "false");
              node.setAttribute("aria-label", "Diagram could not be rendered; source follows");
            }
          },
        ),
    ).pipe(Effect.ignore);
    return Component.noop;
  }).pipe(Effect.scoped, Effect.as(Component.noop)),
);

export const mermaidView = <Msg>(
  h: Html.H<Msg>,
  source: string,
  meta?: string | null,
): View.Input<Msg> =>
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
