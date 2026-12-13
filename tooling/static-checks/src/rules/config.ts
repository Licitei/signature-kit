import { hasDirectiveFor } from "../directives";
import type { Check, CheckContext } from "../model";

const hasLocalPlainSecretBoundary = (context: CheckContext): boolean =>
  hasDirectiveFor(context.sourceFile, context.path, "string-secret", context.lineNumber - 1);

const secretStringField =
  /\b[A-Za-z_$]*(?:password|secret|token|privatekey|apikey|certificate)[A-Za-z_$]*\s*\??\s*:\s*(?:Schema\.String|Schema\.NonEmptyString|nonEmptyString|string)\b/i;

const hasSecretStringInInternalConfig = (context: CheckContext): boolean =>
  !hasLocalPlainSecretBoundary(context) &&
  !/\bcredentials\s*:/.test(context.line) &&
  secretStringField.test(context.line) &&
  !/\b(?:Redacted|Schema\.RedactedFromValue)\b/.test(context.line);

export const configChecks: readonly Check[] = [
  {
    message: "Secrets in internal config must use Redacted, not a plain string.",
    test: hasSecretStringInInternalConfig,
    ignoreImportLine: false,
  },
];
