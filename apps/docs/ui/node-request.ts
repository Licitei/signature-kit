import type { IncomingMessage, ServerResponse } from "node:http";
import { Stream } from "effect";
import { RequestBodyError } from "./request-body";

export const nodeRequest = (request: IncomingMessage, response: ServerResponse): Request => {
  const controller = new AbortController();
  response.once("close", () => controller.abort());
  response.once("finish", () => {
    if (!request.complete) request.destroy();
  });
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  return new Request(new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`), {
    method: request.method,
    headers,
    signal: controller.signal,
    ...(hasBody === true
      ? {
          body: Stream.toReadableStream(
            Stream.fromAsyncIterable<Uint8Array, RequestBodyError>(
              request,
              () => new RequestBodyError({ code: "unreadable" }),
            ),
          ),
          duplex: "half",
        }
      : {}),
  });
};
