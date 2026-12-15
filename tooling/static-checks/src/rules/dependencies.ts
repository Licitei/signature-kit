import { Option, Schema } from "effect";
import type { Check } from "../model";

const publicPackageManifestPattern = /^packages\/[^/]+\/package\.json$/;

const decodeScripts = Schema.decodeUnknownOption(
  Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.Unknown) }),
);

const hasManualTypeScriptScript = (context: Parameters<Check["test"]>[0]): boolean => {
  const scriptName = context.rawLine.match(/^\s*"(build|typecheck)"\s*:/)?.[1];
  if (scriptName === undefined) {
    return false;
  }
  const manifest = decodeScripts(context.parsedJson);
  return Option.isSome(manifest) && typeof manifest.value.scripts[scriptName] === "string";
};

export const dependencyChecks: readonly Check[] = [
  {
    message:
      "Public packages must use @nx/js/typescript inferred build and typecheck targets; do not shadow them with package scripts.",
    test: (context) =>
      publicPackageManifestPattern.test(context.path) && hasManualTypeScriptScript(context),
    ignoreImportLine: false,
  },
];
