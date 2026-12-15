import { LocalClient } from "@signature-kit/browser/client";
import {
  Badge,
  Document,
  Heading,
  Page,
  Paragraph,
  Row,
  Rule,
  SignatureField,
  Stack,
  Text,
} from "@signature-kit/engine/compose";
import { Effect, Layer } from "effect";
import { docsClientLayer } from "./docs-client";
import {
  GenerateDemoExamples,
  HomeDemoMessage,
  ReleaseDemoExamples,
  demoNames,
  demoVariants,
} from "./home-demo";
import type { DemoVariant } from "./home-demo";
import { ObjectUrls, bitmapBlob, pdfBlob } from "./tools/runtime";

const label = (text: string) =>
  Text(text, { color: "accent", fontSize: "caption", fontWeight: 700, letterSpacing: 1.1 });
const small = (text: string) => Text(text, { fontSize: "small", color: "muted" });
const signatureLine = (caption: string, name: string) =>
  Stack([Rule({ background: "accent" }), label(caption), small(name)], { gap: 5, grow: 1 });

const signatureNodes = (variant: DemoVariant) => {
  switch (variant) {
    case "line":
      return [signatureLine("Assinatura do contratante", "Nome completo")];
    case "field":
      return [
        SignatureField("assinatura-contratante", {
          height: 52,
          background: "paper",
          borderRadius: 4,
        }),
        label("Assinatura do contratante"),
        small("Nome completo"),
      ];
    case "witnessed":
      return [
        Row(
          [
            signatureLine("Contratante", "Nome completo"),
            signatureLine("Testemunha", "Nome completo"),
          ],
          { gap: 24 },
        ),
      ];
    case "initials":
      return [
        Row(
          [
            signatureLine("Rubrica", "Iniciais"),
            signatureLine("Rubrica", "Iniciais"),
            signatureLine("Rubrica", "Iniciais"),
          ],
          { gap: 24 },
        ),
      ];
  }
};

const demonstrativeDocument = (variant: DemoVariant, title: string, marked: boolean) =>
  Document(
    Page([
      Heading(title),
      Paragraph(
        "Documento demonstrativo. Este conteúdo é apenas um exemplo visual. Nenhuma assinatura digital é aplicada e nenhum certificado é usado.",
        { textAlign: "justify" },
      ),
      Paragraph(
        "As partes acordam os termos deste documento de exemplo, que serve apenas para mostrar onde a assinatura seria posicionada em contratos comuns.",
        { textAlign: "justify" },
      ),
      Stack([...(marked ? [Badge("MARCA ILUSTRATIVA")] : []), ...signatureNodes(variant)], {
        gap: 8,
        margin: [32, 0, 0, 0],
      }),
    ]),
  );

const generateLayer = GenerateDemoExamples.toLayer(
  Effect.gen(function* () {
    const client = yield* LocalClient;
    const urls = yield* ObjectUrls;
    yield* client.instanceId;
    return ({ marked }) =>
      Effect.forEach(demoVariants, (variant, index) =>
        Effect.uninterruptibleMask((restore) =>
          restore(
            client.composeDocument({
              document: demonstrativeDocument(variant, demoNames[index] ?? "Example", marked),
            }),
          ).pipe(
            Effect.flatMap((revision) =>
              restore(
                Effect.gen(function* () {
                  const bytes = yield* client.exportDocument(revision.handle);
                  const pixels = yield* client.renderPage({
                    handle: revision.handle,
                    pageIndex: 0,
                    scale: 1.5,
                  });
                  const image = yield* bitmapBlob(pixels, "image/png");
                  return { bytes, image };
                }),
              ).pipe(Effect.ensuring(client.releaseDocument(revision.handle).pipe(Effect.ignore))),
            ),
          ),
        ),
      ).pipe(
        Effect.flatMap((examples) =>
          Effect.all({
            pdfs: Effect.forEach(examples, ({ bytes }) => urls.make(pdfBlob(bytes))),
            images: Effect.forEach(examples, ({ image }) => urls.make(image)),
          }),
        ),
        Effect.match({
          onSuccess: ({ pdfs, images }) =>
            HomeDemoMessage.SucceededGenerateDemoExamples({ marked, pdfs, images }),
          onFailure: () => HomeDemoMessage.FailedGenerateDemoExamples(),
        }),
      );
  }),
);

const releaseLayer = ReleaseDemoExamples.toLayer(
  Effect.gen(function* () {
    const urls = yield* ObjectUrls;
    return ({ urls: released }) => urls.revoke(released);
  }),
);

export const homeDemoEngine = <E>(client: Layer.Layer<LocalClient, E>) =>
  Layer.mergeAll(generateLayer, releaseLayer).pipe(
    // [allow-provide: docs demo component assembly]
    Layer.provide([ObjectUrls.layer, client]),
  );

export const homeDemoEngineLayer = homeDemoEngine(docsClientLayer);
