import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Banner } from "../fluid/components/banner";
import { ButtonContent } from "../fluid/components/button";
import { buttonClass } from "../fluid/components/button/classes";
import { Card } from "../fluid/components/card";
import { cx } from "../styles";
import { kit } from "../styles/tools";
import { icon } from "../tool-pages";
import type { IconName } from "../tool-pages";

export type FileDrop<Msg> = {
  readonly id: string;
  readonly accept: string;
  readonly multiple?: boolean;
  readonly glyph: IconName;
  readonly title: string;
  readonly hint: string;
  readonly action: string;
  readonly over: boolean;
  readonly onFiles: (files: ReadonlyArray<File>) => Msg;
  readonly onOver: (over: boolean) => Msg;
};

export const fileDrop = <Msg>(h: Html.H<Msg>, drop: FileDrop<Msg>) =>
  Card(h, {
    key: drop.id,
    border: "outlined",
    selected: drop.over,
    children: [
      h.label
        .attr("class", cx(kit.drop, drop.over && kit.dropOver))
        .attr("for", drop.id)
        .attr("data-drop", drop.id)
        .children(
          h.span.attr("class", cx(kit.dropGlyph)).children(icon(h, drop.glyph)),
          h.span
            .attr("class", cx(kit.dropText))
            .children(
              h.strong.attr("class", cx(kit.dropTitle)).children(drop.title),
              h.span.attr("class", cx(kit.dropHint)).children(drop.hint),
            ),
          h.span.attr("class", cx(kit.dropAction)).children(drop.action),
          h.input
            .attr("id", drop.id)
            .attr("type", "file")
            .attr("accept", drop.accept)
            .attr("multiple", drop.multiple === true ? "" : undefined)
            .attr("class", cx(kit.srOnly))
            .value("")
            .on("change", ({ files }) => (files.length === 0 ? undefined : drop.onFiles(files))),
        ),
    ],
  })
    .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
    .on("dragenter", () => drop.onOver(true))
    .on("dragleave", () => drop.onOver(false))
    .on("drop", ({ files }) => drop.onFiles(files));

export const problemBanner = <Msg>(h: Html.H<Msg>, id: string, message: string | null) =>
  h.div
    .attr("class", cx(kit.problem))
    .attr("data-tool-problem", message === null ? undefined : "")
    .children(
      message === null
        ? null
        : Banner(h, {
            key: `${id}-${message}`,
            props: {
              id,
              title: message,
              status: "error",
              role: "alert",
              size: "compact",
              actions: false,
              appear: true,
            },
          }),
    );

export const downloadLink = <Msg>(
  h: Html.H<Msg>,
  link: {
    readonly href: string;
    readonly name: string;
    readonly label: string;
    readonly variant?: "primary" | "secondary" | "tertiary";
  },
) => {
  const variant = link.variant ?? "primary";
  const look = { variant, children: link.label };
  return h.a
    .attr("href", link.href)
    .attr("download", link.name)
    .attr("data-download", link.name)
    .attr("class", buttonClass(look))
    .attr("data-variant", variant)
    .children(...ButtonContent(h, look));
};

export const statList = <Msg>(
  h: Html.H<Msg>,
  rows: ReadonlyArray<readonly [term: string, value: string]>,
): View.Input<Msg> =>
  h.dl.attr("class", cx(kit.stats)).children(
    rows.map(([term, value]) =>
      h.div
        .key(term)
        .attr("class", cx(kit.stat))
        .children(
          h.dt.attr("class", cx(kit.statTerm)).children(term),
          h.dd.attr("class", cx(kit.statValue)).children(value),
        ),
    ),
  );

export const privacyNote = <Msg>(h: Html.H<Msg>, text: string) =>
  h.p.attr("class", cx(kit.privacy)).children(icon(h, "lock"), text);
