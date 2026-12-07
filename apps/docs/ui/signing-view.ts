import { Component, Mount } from "@effect/ui";
import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Effect } from "effect";
import { shell } from "./styles/shell";
import { icon } from "./icons";
import type { IconName } from "./icons";
import { SigningMount } from "./signing-mount";
import { cx } from "./styles";
import { signing } from "./tool-pages";

export type SigningPreset = "lote" | "rubrica";

const classTokens = (className: string) => className.split(" ").filter((token) => token !== "");

const modeOnTokens = classTokens(cx(signing.modeOn));
const thumbEndTokens = classTokens(cx(signing.modeThumbEnd));
const formRapidTokens = classTokens(cx(signing.formRapid));
const placeWrapTokens = classTokens(cx(signing.placeWrap));
const switchOnTokens = classTokens(cx(signing.switchOn));
const knobOnTokens = classTokens(cx(signing.knobOn));
const radioOnTokens = classTokens(cx(signing.radioOn));
const chevronOpenTokens = classTokens(cx(signing.chevronOpen));
const dropOverTokens = classTokens(cx(signing.dropOver));

const toggleTokens = (element: Element, tokens: ReadonlyArray<string>, on: boolean) => {
  for (const token of tokens) element.classList.toggle(token, on);
};

export const SigningDomMount = Mount.make("SigningDomMount", { args: {} }, (element: HTMLElement) =>
  Effect.gen(function* () {
    const cleanup = yield* Effect.sync(() => {
      const root = element.closest<HTMLElement>("[data-signing-mode]");
      const cleanups: Array<() => void> = [];
      if (root === null) return () => undefined;
      const listen = (target: EventTarget, type: string, handler: (event: Event) => void) => {
        target.addEventListener(type, handler);
        cleanups.push(() => target.removeEventListener(type, handler));
      };
      const tabButtons = Array.from(
        element.querySelectorAll<HTMLButtonElement>("[data-signing-mode-option]"),
      );
      const thumb = element.querySelector<HTMLElement>(":scope > span");
      const panel = root.querySelector<HTMLElement>("[role=tabpanel]");
      const form = root.querySelector<HTMLElement>("form");
      const placeWrap = root.querySelector<HTMLElement>("#signing-place")?.parentElement ?? null;
      const setMode = (mode: string, focus = false) => {
        root.setAttribute("data-signing-mode", mode);
        const activeIndex = mode === "rapida" ? 0 : 1;
        tabButtons.forEach((tab) => {
          const active = tab.getAttribute("data-signing-mode-option") === mode;
          tab.setAttribute("aria-selected", String(active));
          tab.setAttribute("tabindex", active ? "0" : "-1");
          toggleTokens(tab, modeOnTokens, active);
          if (active && focus) tab.focus();
        });
        if (panel !== null) {
          panel.id = `signing-mode-panel-${activeIndex}`;
          panel.setAttribute("aria-labelledby", `signing-mode-tab-${activeIndex}`);
        }
        if (thumb !== null) toggleTokens(thumb, thumbEndTokens, mode === "completa");
        if (form !== null) toggleTokens(form, formRapidTokens, mode === "rapida");
        if (placeWrap !== null) {
          placeWrap.hidden = mode === "rapida";
          toggleTokens(placeWrap, placeWrapTokens, mode !== "rapida");
        }
      };
      tabButtons.forEach((tab, index) => {
        listen(tab, "click", () => {
          const mode = tab.getAttribute("data-signing-mode-option");
          if (mode !== null) setMode(mode);
        });
        const onKeydown = (event: KeyboardEvent) => {
          const offset = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
          if (offset === 0) return;
          event.preventDefault();
          const next = tabButtons[(index + offset + tabButtons.length) % tabButtons.length];
          const mode = next?.getAttribute("data-signing-mode-option");
          if (mode !== null && mode !== undefined) setMode(mode, true);
        };
        tab.addEventListener("keydown", onKeydown);
        cleanups.push(() => tab.removeEventListener("keydown", onKeydown));
      });
      const switches = root.querySelectorAll<HTMLElement>(".signing-toggle [role=switch]");
      for (const control of switches) {
        const knob = control.querySelector<HTMLElement>("span");
        listen(control, "click", () => {
          const checked = control.getAttribute("aria-checked") !== "true";
          control.setAttribute("aria-checked", String(checked));
          toggleTokens(control, switchOnTokens, checked);
          if (knob !== null) toggleTokens(knob, knobOnTokens, checked);
        });
      }
      const trigger = root.querySelector<HTMLButtonElement>("button[aria-expanded]");
      const panelId = trigger?.getAttribute("aria-controls");
      const disclosurePanel =
        panelId !== null && panelId !== undefined
          ? root.querySelector<HTMLElement>(`#${panelId}`)
          : null;
      const chevron = trigger?.querySelector<HTMLElement>("span") ?? null;
      if (trigger !== null && disclosurePanel !== null)
        listen(trigger, "click", () => {
          const open = trigger.getAttribute("aria-expanded") !== "true";
          trigger.setAttribute("aria-expanded", String(open));
          disclosurePanel.hidden = !open;
          if (chevron !== null) toggleTokens(chevron, chevronOpenTokens, open);
        });
      const radios = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-rubric-source]"));
      const hiddenSource = root.querySelector<HTMLInputElement>("input[name=rubricSource]");
      for (const radio of radios)
        listen(radio, "click", () => {
          const value = radio.getAttribute("data-rubric-source");
          for (const other of radios) {
            const selected = other === radio;
            other.setAttribute("aria-checked", String(selected));
            toggleTokens(other, radioOnTokens, selected);
          }
          if (hiddenSource !== null && value !== null) hiddenSource.value = value;
        });
      for (const input of root.querySelectorAll<HTMLInputElement>("input[type=file]")) {
        const zone = input.closest("label");
        if (zone === null) continue;
        const onDragover = (event: DragEvent) => {
          event.preventDefault();
          toggleTokens(zone, dropOverTokens, true);
        };
        const onDragleave = () => toggleTokens(zone, dropOverTokens, false);
        const onDrop = (event: DragEvent) => {
          event.preventDefault();
          toggleTokens(zone, dropOverTokens, false);
          if (input.name === "stampLogo") {
            const dropped = event.dataTransfer?.files;
            if (dropped !== undefined && dropped.length > 0) {
              const transfer = new DataTransfer();
              for (const file of Array.from(dropped)) transfer.items.add(file);
              input.files = transfer.files;
              input.dispatchEvent(new Event("change", { bubbles: true }));
            }
          }
        };
        zone.addEventListener("dragover", onDragover);
        zone.addEventListener("dragleave", onDragleave);
        zone.addEventListener("drop", onDrop);
        cleanups.push(() => {
          zone.removeEventListener("dragover", onDragover);
          zone.removeEventListener("dragleave", onDragleave);
          zone.removeEventListener("drop", onDrop);
        });
      }
      return () => {
        for (const cleanup of cleanups) cleanup();
      };
    });
    return yield* Effect.never.pipe(Effect.ensuring(Effect.sync(cleanup)));
  }).pipe(Effect.as(Component.noop)),
);

const modes: ReadonlyArray<"rapida" | "completa"> = ["rapida", "completa"];
const rubricSources: ReadonlyArray<"certificate" | "text"> = ["certificate", "text"];
type Mode = "rapida" | "completa";

export const signingView = <Msg>(h: Html.H<Msg>, preset?: SigningPreset): View.Input<Msg> => {
  const mode: Mode = preset === "rubrica" ? "completa" : "rapida";
  const appearance = preset === "rubrica";
  const identity = true;
  const date = true;
  const rubric = preset === "rubrica";
  const input = (
    id: string,
    label: string,
    type: string,
    ...extra: ReadonlyArray<readonly [string, string]>
  ) =>
    h.label.attr("class", cx(signing.label)).children(
      label,
      extra.reduce(
        (builder, [name, value]) => builder.attr(name, value),
        h.input
          .attr("id", `signing-${id}`)
          .attr("name", id)
          .attr("type", type)
          .attr("class", cx(type === "color" ? signing.color : signing.control)),
      ),
    );
  const button = (label: string, attribute: string) =>
    h.button
      .attr("type", "button")
      .attr(attribute, "")
      .attr("class", cx(signing.smallButton))
      .children(label);
  const toggle = (id: string, data: string, label: string, checked: boolean) =>
    h.div.attr("class", cx("signing-toggle", signing.switchRow)).children(
      h.span.attr("id", `${id}-label`).children(label),
      h.button
        .attr("type", "button")
        .attr("role", "switch")
        .attr("id", id)
        .attr("aria-checked", checked ? "true" : "false")
        .attr("aria-labelledby", `${id}-label`)
        .attr(data, "")
        .attr("class", cx(signing.switchButton, checked && signing.switchOn))
        .children(
          h.span
            .attr("aria-hidden", "true")
            .attr("class", cx(signing.knob, checked && signing.knobOn)),
        ),
    );
  const fileDrop = (
    id: string,
    name: string,
    label: string,
    hint: string,
    accept: string,
    multiple = false,
    glyph: IconName = "upload",
  ) =>
    h.label.attr("class", cx(signing.drop)).children(
      h.span.attr("class", cx(signing.dropGlyph)).children(icon(h, glyph)),
      h.span
        .attr("class", cx(signing.dropText))
        .children(
          h.strong.attr("class", cx(signing.dropTitle)).children(label),
          h.span.attr("class", cx(signing.dropHint)).children(hint),
        ),
      h.span.attr("class", cx(signing.dropAction)).children("Escolher"),
      h.input
        .attr("id", id)
        .attr("type", "file")
        .attr("name", name)
        .attr("accept", accept)
        .attr("multiple", multiple ? "" : undefined)
        .attr("class", cx(signing.fileInput)),
    );
  const field = (
    id: string,
    legend: string,
    area: "certificate" | "document" | "place" | "sign",
    children: ReadonlyArray<View.Input<Msg>>,
  ) =>
    h.fieldset
      .attr("id", id)
      .attr(
        "class",
        cx(
          area === "place" ? signing.card : signing.flat,
          area === "certificate"
            ? signing.areaCertificate
            : area === "document"
              ? signing.areaDocument
              : area === "place"
                ? signing.areaPlace
                : signing.areaSign,
        ),
      )
      .children(
        h.legend
          .attr("class", cx(area === "place" ? signing.legend : signing.srOnly))
          .children(legend),
        h.div.attr("class", cx(signing.fields)).children(...children),
      );
  return h.section
    .attr("class", cx("docs-content", signing.page))
    .attr("data-ph-no-capture", "")
    .attr("data-analytics-sensitive", "")
    .attr("data-signing-mode", mode)
    .onMount(SigningMount({}).pipe(Mount.map(() => Component.noop)))
    .children(
      h.div
        .attr("class", cx(signing.modes))
        .attr("role", "tablist")
        .attr("aria-label", "Modo de assinatura")
        .onMount(SigningDomMount({}))
        .children(
          h.span
            .attr("class", cx(signing.modeThumb, mode === "completa" && signing.modeThumbEnd))
            .attr("aria-hidden", "true"),
          ...modes.map((value, index) =>
            h.button
              .attr("type", "button")
              .attr("role", "tab")
              .attr("id", `signing-mode-tab-${index}`)
              .attr("aria-selected", value === mode ? "true" : "false")
              .attr("aria-controls", `signing-mode-panel-${index}`)
              .attr("tabindex", value === mode ? "0" : "-1")
              .attr("data-signing-mode-option", value)
              .attr("class", cx(signing.mode, value === mode && signing.modeOn))
              .children(
                icon(h, value === "rapida" ? "zap" : "sliders"),
                value === "rapida" ? "Rápida" : "Completa",
              ),
          ),
        ),
      h.p
        .attr("class", cx(signing.privacy))
        .children(
          icon(h, "lock"),
          "PDF, certificado e senha ficam no seu navegador. Nada é enviado.",
        ),
      h.div
        .attr("id", `signing-mode-panel-${mode === "rapida" ? "0" : "1"}`)
        .attr("role", "tabpanel")
        .attr("aria-labelledby", `signing-mode-tab-${mode === "rapida" ? "0" : "1"}`)
        .children(
          h.form.attr("class", cx(signing.form, mode === "rapida" && signing.formRapid)).children(
            field("signing-certificate", "Certificado", "certificate", [
              fileDrop(
                "signing-pfx",
                "pfx",
                "Certificado A1",
                ".pfx ou .p12",
                ".pfx,.p12",
                false,
                "key",
              ),
              h.div
                .attr("class", cx(signing.group))
                .children(
                  h.span.attr("class", cx(signing.groupGlyph)).children(icon(h, "lock")),
                  h.input
                    .attr("id", "signing-password")
                    .attr("name", "password")
                    .attr("type", "password")
                    .attr("aria-label", "Senha do certificado")
                    .attr("placeholder", "Senha do certificado")
                    .attr("autocomplete", "off")
                    .attr("class", cx(signing.groupInput)),
                  h.button
                    .attr("type", "button")
                    .attr("data-load-identity", "")
                    .attr("class", cx(signing.groupButton))
                    .children("Carregar"),
                ),
              h.p.attr("data-identity", "").attr("class", cx(signing.hint)),
            ]),
            field("signing-document", "Documentos", "document", [
              fileDrop(
                "signing-pdf",
                "pdf",
                "PDFs para assinar",
                "Arraste ou escolha até 100 PDFs",
                "application/pdf,.pdf",
                true,
              ),
            ]),
            h.div
              .attr("class", cx(signing.areaPlace, mode !== "rapida" && signing.placeWrap))
              .attr("hidden", mode === "rapida" ? "" : undefined)
              .children(
                field("signing-place", "Posição e carimbo", "place", [
                  h.div
                    .attr("data-preview", "")
                    .attr("class", cx(signing.stage))
                    .children(
                      h.p
                        .attr("class", cx(signing.hint))
                        .children("Envie um PDF e clique na página para posicionar a assinatura."),
                    ),
                  h.div
                    .attr("class", cx(signing.actions))
                    .children(
                      button("Página anterior", "data-previous"),
                      button("Próxima página", "data-next"),
                      button("Posicionar automaticamente", "data-auto"),
                    ),
                  h.div.attr("class", cx(signing.appearance)).children(
                    h.button
                      .attr("type", "button")
                      .attr("aria-expanded", appearance ? "true" : "false")
                      .attr("aria-controls", "signing-appearance-panel")
                      .attr("class", cx(signing.appearanceButton))
                      .children(
                        "Aparência do carimbo",
                        h.span
                          .attr("class", cx(signing.chevron, appearance && signing.chevronOpen))
                          .attr("aria-hidden", "true")
                          .children(icon(h, "chevron")),
                      ),
                    h.div
                      .attr("id", "signing-appearance-panel")
                      .attr("hidden", appearance ? undefined : "")
                      .attr("class", cx(signing.fields, signing.appearancePanel))
                      .children(
                        input("stampTitle", "Título da assinatura", "text"),
                        input("stampColor", "Cor", "color", ["value", "#3B5BDB"]),
                        fileDrop(
                          "signing-logo",
                          "stampLogo",
                          "Logo PNG",
                          "Opcional",
                          "image/png,.png",
                        ),
                        button("Remover logo", "data-remove-logo"),
                        toggle(
                          "signing-stamp-identity",
                          "data-stamp-identity",
                          "Exibir dados do signatário",
                          identity,
                        ),
                        toggle("signing-stamp-date", "data-stamp-date", "Exibir data", date),
                        toggle(
                          "signing-rubric",
                          "data-rubric",
                          "Rubricar as demais páginas",
                          rubric,
                        ),
                        h.div
                          .attr("role", "radiogroup")
                          .attr("aria-label", "Origem da rubrica")
                          .attr("class", cx(signing.radios))
                          .children(
                            h.input
                              .attr("type", "hidden")
                              .attr("name", "rubricSource")
                              .attr("value", "certificate"),
                            ...rubricSources.map((value) =>
                              h.button
                                .attr("type", "button")
                                .attr("role", "radio")
                                .attr("aria-checked", value === "certificate" ? "true" : "false")
                                .attr("data-rubric-source", value)
                                .attr(
                                  "class",
                                  cx(signing.radio, value === "certificate" && signing.radioOn),
                                )
                                .children(
                                  value === "text" ? "Texto digitado" : "Nome do certificado",
                                ),
                            ),
                          ),
                        input("rubricText", "Texto da rubrica", "text", ["maxlength", "120"]),
                      ),
                  ),
                ]),
              ),
            field("signing-sign", "Assinar", "sign", [
              h.div
                .attr("class", cx(signing.actions))
                .children(
                  h.button
                    .attr("type", "submit")
                    .attr("data-submit", "")
                    .attr("class", cx(shell.primary, signing.submit))
                    .children(icon(h, "pen"), "Assinar"),
                  h.button
                    .attr("type", "button")
                    .attr("data-cancel", "")
                    .attr("hidden", "")
                    .attr("class", cx(signing.cancel))
                    .children("Cancelar"),
                ),
              h.div
                .attr("id", "signing-progress")
                .attr("role", "progressbar")
                .attr("aria-label", "Progresso da assinatura")
                .attr("data-progress", "")
                .attr("hidden", ""),
              h.p.attr("data-status", "").attr("role", "status").attr("class", cx(signing.hint)),
              h.div.attr("data-downloads", "").attr("class", cx(signing.downloads)),
            ]),
          ),
        ),
    );
};
