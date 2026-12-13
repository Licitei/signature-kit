import type { IcpBrasilCertificateType, SignaturePolicyKind, ValidationPolicy } from "./report.js";

const certificatePolicyArc = "2.16.76.1.2.";
const signaturePolicyArc = "2.16.76.1.7.1.";

const certificateTypes: ReadonlyArray<readonly [string, IcpBrasilCertificateType]> = [
  ["1", "A1"],
  ["2", "A2"],
  ["3", "A3"],
  ["4", "A4"],
  ["101", "S1"],
  ["102", "S2"],
  ["103", "S3"],
  ["104", "S4"],
  ["201", "SE-S"],
  ["202", "SE-H"],
  ["303", "T3"],
  ["304", "T4"],
  ["401", "AE-S"],
  ["402", "AE-H"],
  ["500", "CF-e-SAT"],
  ["550", "OM-BR"],
];

export const icpBrasilCertificateType = (
  policies: ReadonlyArray<string>,
): IcpBrasilCertificateType | undefined => {
  const arcs = policies.flatMap((oid) =>
    oid.startsWith(certificatePolicyArc)
      ? [oid.slice(certificatePolicyArc.length).split(".")[0]]
      : [],
  );
  if (arcs.length === 0) return undefined;
  return certificateTypes.find(([arc]) => arcs.includes(arc))?.[1] ?? "other";
};

const cadesKinds: ReadonlyArray<readonly [string, SignaturePolicyKind]> = [
  ["1", "AD-RB"],
  ["2", "AD-RT"],
  ["3", "AD-RV"],
  ["4", "AD-RC"],
  ["5", "AD-RA"],
];
const padesKinds: ReadonlyArray<readonly [string, SignaturePolicyKind]> = [
  ["11", "AD-RB"],
  ["12", "AD-RT"],
  ["13", "AD-RC"],
  ["14", "AD-RA"],
];

export const icpBrasilSignaturePolicy = (oid: string): ValidationPolicy => {
  if (!oid.startsWith(signaturePolicyArc)) return { oid };
  const [kindArc = "", major = "", minor] = oid.slice(signaturePolicyArc.length).split(".");
  const pades = padesKinds.find(([arc]) => arc === kindArc);
  if (pades !== undefined) {
    return { oid, family: "PAdES", kind: pades[1], version: `${major}.${minor ?? "0"}` };
  }
  const cades = cadesKinds.find(([arc]) => arc === kindArc);
  if (cades !== undefined) {
    return { oid, family: "CAdES", kind: cades[1], version: `${major}.${minor ?? "0"}` };
  }
  return { oid };
};
