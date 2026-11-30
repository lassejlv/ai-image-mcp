//! The OpenAI Images API, also spoken by many other services through `base_url`.

import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

import { json, jsonBody } from "../http.ts";
import { extensionFor, type ImageRequest } from "../image.ts";
import { authorized, type Client, type JsonObject, mergeJson, newestFirst, put, url } from "./client.ts";
import { ImagesResponse, intoImages } from "./images-api.ts";

export const requestBody = (request: ImageRequest): JsonObject => {
  const s = request.settings;
  const body: JsonObject = { model: request.model, prompt: request.prompt };
  put(body, "n", s.n);
  put(body, "size", s.size);
  put(body, "quality", s.quality);
  put(body, "background", s.background);
  put(body, "output_format", s.output_format);
  put(body, "output_compression", s.output_compression);
  return mergeJson(body, s.extra);
};

/** Edits are multipart: every body field becomes a text part and each image an `image[]` file. */
const editForm = (request: ImageRequest, body: JsonObject): FormData => {
  const form = new FormData();
  for (const [key, value] of Object.entries(body)) {
    form.append(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  request.inputImages.forEach((image, i) => {
    form.append(
      "image[]",
      new Blob([image.data], { type: image.mimeType }),
      `image-${i + 1}.${extensionFor(image.mimeType)}`,
    );
  });
  return form;
};

export const generate = Effect.fn("OpenAi.generate")(function* (client: Client, request: ImageRequest) {
  const body = requestBody(request);
  const response = yield* authorized(client, (bearer) => {
    const base =
      request.inputImages.length === 0
        ? HttpClientRequest.post(url(client, "images/generations")).pipe(jsonBody(body))
        : HttpClientRequest.post(url(client, "images/edits")).pipe(
            HttpClientRequest.bodyFormData(editForm(request, body)),
          );
    return json(client.name, ImagesResponse, base.pipe(HttpClientRequest.bearerToken(bearer.token)));
  });
  return yield* intoImages(response);
});

const ModelList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      created: Schema.optionalKey(Schema.NullOr(Schema.Number)),
      /** Set by some compatible services (e.g. Together) to `"image"`. */
      type: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
});

/** Image models from `GET /models`, newest first. */
export const models = Effect.fn("OpenAi.models")(function* (client: Client) {
  const list = yield* authorized(client, (bearer) =>
    json(client.name, ModelList, HttpClientRequest.get(url(client, "models")).pipe(HttpClientRequest.bearerToken(bearer.token))),
  );
  return newestFirst(
    list.data
      .filter((m) => m.id.includes("image") || m.id.startsWith("dall-e") || m.type === "image")
      .map((m) => [m.created ?? 0, m.id] as const),
  );
});
