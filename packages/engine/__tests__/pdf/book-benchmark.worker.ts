import { MutableRef } from "effect";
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

const session = MutableRef.make<ReturnType<typeof openSlicedWasm> | undefined>(undefined);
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
    const opened = openSlicedWasm(request.module, request.pdf, request.index, request.projection);
    MutableRef.set(session, opened);
    globalThis.postMessage(opened.uploadMs);
    return;
  }
  const current = MutableRef.get(session);
  if (current === undefined) {
    globalThis.reportError(new Error("Book worker is not initialized"));
    return;
  }
  globalThis.postMessage(current.read(request.start, request.end));
};
