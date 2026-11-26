import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { landing } from "../foldkit/styles/landing";
import { shell } from "../foldkit/styles/shell";
import { cx } from "./styles";
import en from "../messages/en-US.json";
import pt from "../messages/pt-BR.json";
import type { Locale } from "./content";
import { pagePath } from "./routes";

export const brandMark = <Msg>(h: Html.H<Msg>): View.Input<Msg> =>
  h.el("svg").attr("viewBox", "0 0 24 24").attr("aria-hidden", "true").attr("class", cx(landing.brandMark)).children(
    h.el("circle").attr("cx", "12").attr("cy", "12").attr("r", "11").attr("class", cx(landing.markDisc)),
    h.el("path").attr("d", "M7 12.5l3.2 3.2L17 9").attr("class", cx(landing.markCheck)),
  );

const seal = <Msg>(h: Html.H<Msg>): View.Input<Msg> =>
  h.el("svg").attr("viewBox", "0 0 240 240").attr("aria-hidden", "true").attr("class", cx(landing.seal)).children(
    h
      .el("defs")
      .children(
        h
          .el("path")
          .attr("id", "seal-orbit")
          .attr("d", "M120 120m-88 0a88 88 0 1 1 176 0a88 88 0 1 1 -176 0"),
      ),
    h.el("circle").attr("cx", "120").attr("cy", "120").attr("r", "112").attr("class", cx(landing.sealRing)),
    h.el("circle").attr("cx", "120").attr("cy", "120").attr("r", "100").attr("class", cx(landing.sealDash)),
    h.el("text").attr("class", cx(landing.sealText)).children(
      h
        .el("textPath")
        .attr("href", "#seal-orbit")
        .attr("textLength", "548")
        .children("SIGNATUREKIT · EFFECT · WEBCRYPTO · OFFLINE · "),
    ),
    h.el("circle").attr("cx", "120").attr("cy", "120").attr("r", "64").attr("class", cx(landing.sealCore)),
    h.el("path").attr("d", "M96 122l16 16 32-34").attr("class", cx(landing.sealCheck)),
  );

export const homeView = <Msg>(h: Html.H<Msg>, locale: Locale): View.Input<Msg> => {
  const copy = locale === "pt-BR" ? pt : en;
  return h.section.attr("class", cx(landing.hero)).children(
    h.div.attr("class", cx(landing.heroGrid)).children(
      h.div.attr("class", cx(landing.heroCopy)).children(
        h.h1.attr("class", cx(landing.title)).children(copy.hero_title),
        h.p.children(copy.hero_subhead),
        h.div.attr("class", cx(landing.actions)).children(
          h.a.attr("href", pagePath(locale, "docs")).attr("class", cx(shell.primary,landing.wide,)).children(copy.hero_cta_docs),
        ),
      ),
      h.div.attr("class", cx(landing.visual)).children(seal(h)),
    ),
  );
};
