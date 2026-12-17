import type { IncomingMessage, ServerResponse } from "node:http";
import { Stream } from "effect";
import { RequestBodyError } from "./request-body";

export const nodeRequest = (request: IncomingMessage, response: ServerResponse): Request => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers.set(key, Array.isArray(value) ? value.join(", ") : value);
  }
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const controller = new AbortController();
  const incoming = new Request(
    new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`),
    {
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
    },
  );
  const release = () => {
    const body = incoming.body;
    if (body !== null && !body.locked) void body.cancel();
    if (!request.complete) request.destroy();
  };
  response.once("finish", release);
  response.once("close", () => {
    controller.abort();
    release();
  });
  return incoming;
};
