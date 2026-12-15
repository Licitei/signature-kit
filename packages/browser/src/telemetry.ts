import { SecureRandom } from "effect/crypto";
import { SignatureKitEventSchema, type SignatureKitEvent } from "@signature-kit/engine/events";
import { Option, Schema, Redacted } from "effect";

const decode = Schema.decodeUnknownOption(SignatureKitEventSchema, { onExcessProperty: "error" });
const properties = new Set([
  "schemaVersion",
  "durationMs",
  "wasmMs",
  "cryptoMs",
  "queueWaitMs",
  "format",
  "byteBucket",
  "pageBucket",
  "code",
  "pdfCode",
  "composeCode",
  "cmsCode",
  "module",
  "status",
  "check",
  "mode",
  "conformance",
  "appearanceKind",
  "policy",
  "keyKind",
  "holderKind",
  "totalBucket",
  "completedBucket",
]);

const loopback = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const createAnonymousPostHogSink = ({
  apiKey,
  host,
  appVersion,
  allowInsecureLocalhost = false,
}: {
  readonly apiKey: Redacted.Redacted<string> | string;
  readonly host: string;
  readonly appVersion?: string;
  readonly allowInsecureLocalhost?: boolean;
}) => {
  const endpoint = new URL("/capture/", host);
  Schema.asserts(
    Schema.instanceOf(URL).check(
      Schema.makeFilter(
        ({ protocol, hostname }) =>
          protocol === "https:" ||
          (allowInsecureLocalhost && protocol === "http:" && loopback.has(hostname)) ||
          "Anonymous telemetry requires an HTTPS host",
      ),
    ),
    endpoint,
  );
  const key = typeof apiKey === "string" ? Redacted.make(apiKey) : apiKey;
  if (appVersion !== undefined)
    Schema.asserts(
      Schema.String.check(Schema.isPattern(/^\d+(?:\.\d+){0,3}(?:-(?:rc|beta|alpha)\.\d+)?$/)),
      appVersion,
    );
  return async (input: SignatureKitEvent) => {
    const decoded = decode(input);
    if (Option.isNone(decoded) || decoded.value.type.startsWith("worker.")) return;
    const event = decoded.value;
    const data = Object.fromEntries(Object.entries(event).filter(([key]) => properties.has(key)));
    const response = await fetch(endpoint, {
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_key: Redacted.value(key),
        event: event.type,
        properties: {
          ...data,
          appVersion,
          distinct_id: SecureRandom.uuidV4Unsafe(),
          $geoip_disable: true,
          $process_person_profile: false,
        },
      }),
    });
    if (!response.ok) return Promise.reject(new Error("Anonymous telemetry delivery failed"));
  };
};
