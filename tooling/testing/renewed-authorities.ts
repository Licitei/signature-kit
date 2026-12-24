import { Effect, Schema } from "effect";
import { readFile } from "node:fs/promises";

const Authorities = Schema.fromJsonString(
  Schema.Struct({
    issuer: Schema.Uint8ArrayFromBase64,
    recased: Schema.Array(Schema.Uint8ArrayFromBase64),
    renewed: Schema.Array(Schema.Uint8ArrayFromBase64),
    timestamp: Schema.Array(Schema.Uint8ArrayFromBase64),
  }),
);
const directory = new URL("./fixtures/renewed-authorities/", import.meta.url);

export const renewedAuthorities = Effect.gen(function* () {
  const [pdf, text] = yield* Effect.promise(() =>
    Promise.all([
      readFile(new URL("signed.pdf", directory)),
      readFile(new URL("authorities.json", directory), "utf8"),
    ]),
  );
  return { pdf: new Uint8Array(pdf), ...(yield* Schema.decodeEffect(Authorities)(text)) };
});
