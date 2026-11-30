//! HTTP helpers shared by providers and login flows, and the errors they fail with.

import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { type GeneratedImage, generatedImage } from "./image.ts";

/** A failure with a message meant for the person or the MCP client. */
export class AppError extends Schema.TaggedError<AppError>()("AppError", {
  message: Schema.String,
}) {}

/** A non-success HTTP response, with the service's own error message when it sent one. */
export class HttpStatusError extends Schema.TaggedError<HttpStatusError>()("HttpStatusError", {
  status: Schema.Number,
  message: Schema.String,
}) {}

export type Failure = AppError | HttpStatusError;

export const fail = (message: string) => Effect.fail(new AppError({ message }));

/** Prefixes any failure's message with `context`, keeping the original reason after a colon. */
export const withContext =
  (context: string) =>
  <A, R>(effect: Effect.Effect<A, Failure, R>): Effect.Effect<A, AppError, R> =>
    Effect.mapError(effect, (error) => new AppError({ message: `${context}: ${error.message}` }));

/** A JSON request body. */
export const jsonBody = (value: unknown) => HttpClientRequest.bodyText(JSON.stringify(value), "application/json");

/** Sends `request` and fails with an {@link HttpStatusError} unless it succeeded. */
export const send = Effect.fn("http.send")(function* (service: string, request: HttpClientRequest.HttpClientRequest) {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client
    .execute(request)
    .pipe(Effect.mapError((error) => new AppError({ message: `${service} request failed: ${error.message}` })));
  if (response.status >= 200 && response.status < 300) return response;
  const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
  return yield* new HttpStatusError({
    status: response.status,
    message: `${service} returned HTTP ${response.status}: ${errorMessage(body)}`,
  });
});

/** Reads a response body as JSON and decodes it with `schema`. */
export const decodeJson = <S extends Schema.Top & { readonly DecodingServices: never }>(
  service: string,
  schema: S,
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<S["Type"], AppError> =>
  response.json.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema)),
    Effect.mapError((error) => new AppError({ message: `${service} sent an unexpected response: ${error.message}` })),
  );

/** Sends `request`, checks the status, and decodes the JSON body with `schema`. */
export const json = <S extends Schema.Top & { readonly DecodingServices: never }>(
  service: string,
  schema: S,
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<S["Type"], Failure, HttpClient.HttpClient> =>
  send(service, request).pipe(Effect.flatMap((response) => decodeJson(service, schema, response)));

/** True when the failure is an HTTP 401 from the remote service. */
export const isUnauthorized = (error: Failure): boolean =>
  error._tag === "HttpStatusError" && error.status === 401;

/** Downloads an image a provider returned by URL, or one given as input. */
export const downloadImage = Effect.fn("http.downloadImage")(function* (url: string) {
  const response = yield* send("image download", HttpClientRequest.get(url));
  const headerMime = response.headers["content-type"]?.split(";")[0]?.trim();
  const data = yield* response.arrayBuffer.pipe(
    Effect.mapError((error) => new AppError({ message: `image download failed: ${error.message}` })),
  );
  return generatedImage(new Uint8Array(data), headerMime?.startsWith("image/") ? headerMime : undefined);
}) satisfies (url: string) => Effect.Effect<GeneratedImage, Failure, HttpClient.HttpClient>;

const ERROR_POINTERS = [
  ["error", "message"],
  ["error_description"],
  ["detail", "message"],
  ["detail"],
  ["message"],
  ["error"],
] as const;

/** The service's own error message from a response body, else the trimmed body. */
export const errorMessage = (body: string): string => {
  let fromJson: string | undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    for (const pointer of ERROR_POINTERS) {
      const value = pointer.reduce<unknown>(
        (node, key) => (node !== null && typeof node === "object" ? (node as Record<string, unknown>)[key] : undefined),
        parsed,
      );
      if (typeof value === "string") {
        fromJson = value;
        break;
      }
    }
  } catch {
    fromJson = undefined;
  }
  const message = fromJson ?? body.trim();
  return message === "" ? "no error details" : [...message].slice(0, 800).join("");
};
