//! A stand-in for outgoing HTTP: tests answer the Worker's provider and login calls.

import { Effect, Layer } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

export interface Call {
  readonly method: string;
  readonly url: URL;
  readonly request: Request;
}

/** Routes outgoing requests to `handler` and records them in `calls`. */
export const mockHttp = (handler: (call: Call) => Response | Promise<Response>) => {
  const calls: Call[] = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) =>
      Effect.promise(async () => {
        const body =
          request.body._tag === "Uint8Array"
            ? request.body.body
            : request.body._tag === "FormData"
              ? request.body.formData
              : undefined;
        const web = new Request(url, {
          method: request.method,
          headers: new Headers(Object.entries(request.headers)),
          body,
        });
        const call = { method: request.method, url, request: web.clone() };
        calls.push(call);
        return HttpClientResponse.fromWeb(request, await handler(call));
      }),
    ),
  );
  return { layer, calls };
};

/** A one-pixel PNG. */
export const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);

export const PNG_B64 = btoa(String.fromCharCode(...PNG));

/** A JWT-shaped token with the given claims; only the payload matters to this server. */
export const jwt = (claims: Record<string, unknown>) =>
  `e30.${btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}.sig`;
