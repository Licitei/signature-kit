import { Effect, Layer, Schema, Struct } from "effect";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Transferable from "effect/workers/Transferable";
import type { ToolsRpcs } from "@signature-kit/engine/rpc";
import { LocalError, SigningRpcs } from "@signature-kit/engine/rpc-signing";
import { signingWorkerModuleLoaderLayer } from "@signature-kit/engine/wasm/signing-browser";
import { localWorkerRuntime } from "./local-worker-runtime.js";
import type { LocalWorkerOptions } from "./local-worker-runtime.js";
export { LocalWorkerOptionsSchema } from "./local-worker-runtime.js";
export type { LocalWorkerOptions } from "./local-worker-runtime.js";

const unavailable = () => Effect.fail(new LocalError({ code: "operationUnavailable" }));
const unavailableHandlers = {
  PdfReadPage: unavailable,
  PdfMerge: unavailable,
  PdfRedact: unavailable,
  PdfSanitize: unavailable,
  PdfDecrypt: unavailable,
  PdfOptimizeToTarget: unavailable,
  PdfCompose: unavailable,
  PdfComposeDocument: unavailable,
  PdfValidationReport: unavailable,
  PdfAddRubricFields: unavailable,
  ParserParseCsv: unavailable,
  ParserWriteCsv: unavailable,
  ParserParseXlsx: unavailable,
  ParserWriteXlsx: unavailable,
  ParserParseDocx: unavailable,
  ParserParseRtf: unavailable,
  ParserScanXml: unavailable,
  ParserZipList: unavailable,
  ParserZipReadEntry: unavailable,
  ParserZipCreate: unavailable,
  ParserZipExtract: unavailable,
  ParserExtractText: unavailable,
  PdfOptimize: unavailable,
  PdfTransform: unavailable,
  PdfSplit: unavailable,
  PdfRenderPage: unavailable,
  PdfVerify: unavailable,
  PdfCompare: unavailable,
  PdfValidate: unavailable,
  ZipExtract: unavailable,
} satisfies Record<RpcGroup.Rpcs<typeof ToolsRpcs>["_tag"], typeof unavailable>;

const unavailableRpcs = RpcGroup.make(
  ...Struct.keys(unavailableHandlers)
    .filter((tag) => tag !== "ZipExtract")
    .map((tag) => Rpc.make(tag, { payload: Schema.Unknown, error: LocalError })),
  Rpc.make("ZipExtract", {
    payload: { bytes: Transferable.Uint8Array, limits: Schema.optional(Schema.Unknown) },
    error: LocalError,
  }),
);
const signingWorkerRpcs = SigningRpcs.merge(unavailableRpcs);
const unavailableHandlersLayer = unavailableRpcs.toLayer(unavailableHandlers);

export const signingWorker = (options: LocalWorkerOptions = {}) =>
  localWorkerRuntime(
    RpcServer.layer(signingWorkerRpcs, {
      spanPrefix: "local.worker",
      disableTracing: options.tracing !== true,
    }).pipe(Layer.provide(unavailableHandlersLayer)),
    options,
    signingWorkerModuleLoaderLayer,
    Layer.empty,
  );
