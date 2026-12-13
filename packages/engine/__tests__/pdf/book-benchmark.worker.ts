import type { PdfCoreBookRange } from "../../dist/wasm/tool-schemas.js";
import type { BookProjection } from "../../bench/book-projection.ts";
import { openSlicedWasm, openWasm } from "../../bench/book-wasm.ts";

type Initialize = {
  readonly module: WebAssembly.Module;
  readonly pdf: Uint8Array;
  readonly index?: Uint8Array;
  readonly projection?: BookProjection;
  readonly planOnly?: boolean;
};

let session: ReturnType<typeof openSlicedWasm> | undefined;
globalThis.onmessage = (event: MessageEvent<Initialize | PdfCoreBookRange>) => {
  const request = event.data;
  if ("module" in request) {
    if (request.planOnly === true) {
      const planner = openWasm(request.module, request.pdf);
      const index = planner.prepare();
      planner.close();
      globalThis.postMessage(index, [index.buffer]);
      return;
    }
    session = openSlicedWasm(request.module, request.pdf, request.index, request.projection);
    globalThis.postMessage(session.uploadMs);
    return;
  }
  if (session === undefined) {
    globalThis.reportError(new Error("Book worker is not initialized"));
    return;
  }
  globalThis.postMessage(session.read(request.start, request.end));
};
