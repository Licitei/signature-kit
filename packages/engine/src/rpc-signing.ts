import type {
  A1SessionBinding,
  A1SignDocument,
  BatchPrepareInput,
  WorkerPrepareOptions,
} from "./contracts/signing.js";
export * from "./contracts/signing.js";

export const needsStampRenderer = ({
  appearance,
  rubric,
}: Pick<WorkerPrepareOptions, "appearance" | "rubric">) =>
  appearance.kind === "stampConfig" ||
  typeof rubric === "string" ||
  (typeof rubric === "object" && "kind" in rubric);

export const signingOptions = (
  {
    field,
    appearance,
    stamp,
    policy = "cades",
    signatoryId,
    rubric,
    rubricConfig,
    reason,
    location,
    docMdp,
    signatory,
  }: Omit<A1SignDocument, "pdf">,
  { generation, sessionId }: A1SessionBinding,
): WorkerPrepareOptions | undefined => {
  const target =
    field ??
    (signatoryId === undefined
      ? undefined
      : ({
          kind: "existing",
          name: "signature-" + signatoryId,
        } satisfies WorkerPrepareOptions["field"]));
  if (target === undefined) return undefined;
  return {
    session: { generation, sessionId },
    field: target,
    policy,
    reason,
    location,
    docMdp,
    signatory,
    appearance:
      appearance ??
      (stamp === undefined
        ? { kind: "none" }
        : { kind: "stampConfig", config: stamp, fields: { reason, location } }),
    rubric:
      rubric ??
      (rubricConfig === undefined
        ? undefined
        : {
            kind: "rubricConfig",
            config: rubricConfig,
            name: signatoryId === undefined ? undefined : "rubric-" + signatoryId,
          }),
  };
};

export const batchSigningOptions = (
  { template: { field, stampConfig, ...template }, session }: BatchPrepareInput,
  { anchors }: BatchPrepareInput["documents"][number],
) => {
  if (field.kind !== "anchor")
    return signingOptions({ ...template, stamp: stampConfig, field }, session);
  const placement =
    anchors !== undefined && Object.hasOwn(anchors, field.anchor)
      ? anchors[field.anchor]
      : undefined;
  if (placement === undefined) return undefined;
  return signingOptions(
    {
      ...template,
      stamp: stampConfig,
      field: { kind: "create", name: field.name, ...placement },
    },
    session,
  );
};
