//! QuiverAI's Arrow models, which generate vector SVGs from a prompt and optional
//! reference images.

import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

import { json, jsonBody } from "../http.ts";
import { type GeneratedImage, type ImageRequest, toBase64 } from "../image.ts";
import { authorized, type Client, type JsonObject, mergeJson, newestFirst, put, url } from "./client.ts";

const SvgResponse = Schema.Struct({
  data: Schema.optionalKey(
    Schema.Array(Schema.Struct({ svg: Schema.String, mime_type: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
  ),
});

const ModelList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      created: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      supported_operations: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
    }),
  ),
});

export const requestBody = (request: ImageRequest): JsonObject => {
  const body: JsonObject = { model: request.model, prompt: request.prompt };
  put(body, "n", request.settings.n);
  if (request.inputImages.length > 0) {
    body.references = request.inputImages.map((image) => ({ base64: toBase64(image.data) }));
  }
  return mergeJson(body, request.settings.extra);
};

export const generate = Effect.fn("Quiver.generate")(function* (client: Client, request: ImageRequest) {
  const body = requestBody(request);
  const response = yield* authorized(client, (bearer) =>
    json(
      client.name,
      SvgResponse,
      HttpClientRequest.post(url(client, "svgs/generations")).pipe(
        HttpClientRequest.bearerToken(bearer.token),
        jsonBody(body),
      ),
    ),
  );
  return (response.data ?? []).map(
    (item): GeneratedImage => ({
      data: new TextEncoder().encode(item.svg),
      mimeType: item.mime_type ?? "image/svg+xml",
    }),
  );
});

/** Models from `GET /models` that can generate SVGs, newest first. */
export const models = Effect.fn("Quiver.models")(function* (client: Client) {
  const list = yield* authorized(client, (bearer) =>
    json(client.name, ModelList, HttpClientRequest.get(url(client, "models")).pipe(HttpClientRequest.bearerToken(bearer.token))),
  );
  return newestFirst(
    list.data
      .filter((m) => !m.supported_operations?.length || m.supported_operations.some((op) => op.includes("generat")))
      .map((m) => [m.created ?? 0, m.id] as const),
  );
});
