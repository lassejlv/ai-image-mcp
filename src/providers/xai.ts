//! xAI Grok Imagine. Works with a SuperGrok / X Premium+ login or an xAI API key.

import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

import { AppError, json, jsonBody } from "../http.ts";
import { dataUri, type ImageRequest } from "../image.ts";
import { authorized, type Client, type JsonObject, mergeJson, newestFirst, put, url } from "./client.ts";
import { ImagesResponse, intoImages } from "./images-api.ts";

export const requestBody = (request: ImageRequest): Effect.Effect<JsonObject, AppError> => {
  const s = request.settings;
  if (s.quality === "high") return Effect.fail(new AppError({ message: "xAI supports quality low, medium or auto" }));
  const body: JsonObject = { model: request.model, prompt: request.prompt, response_format: "b64_json" };
  put(body, "n", s.n);
  put(body, "aspect_ratio", s.aspect_ratio);
  put(body, "resolution", s.resolution?.toLowerCase());
  put(body, "quality", s.quality);
  const images = request.inputImages.map((image) => ({ type: "image_url", url: dataUri(image) }));
  if (images.length === 1) body.image = images[0];
  if (images.length > 1) body.images = images;
  return Effect.succeed(mergeJson(body, s.extra));
};

export const generate = Effect.fn("Xai.generate")(function* (client: Client, request: ImageRequest) {
  const body = yield* requestBody(request);
  const path = request.inputImages.length === 0 ? "images/generations" : "images/edits";
  const response = yield* authorized(client, (bearer) =>
    json(
      client.name,
      ImagesResponse,
      HttpClientRequest.post(url(client, path)).pipe(HttpClientRequest.bearerToken(bearer.token), jsonBody(body)),
    ),
  );
  return yield* intoImages(response);
});

const ModelList = Schema.Struct({
  models: Schema.Array(Schema.Struct({ id: Schema.String, created: Schema.optionalKey(Schema.NullOr(Schema.Number)) })),
});

/** Models from `GET /image-generation-models`, newest first. */
export const models = Effect.fn("Xai.models")(function* (client: Client) {
  const list = yield* authorized(client, (bearer) =>
    json(
      client.name,
      ModelList,
      HttpClientRequest.get(url(client, "image-generation-models")).pipe(HttpClientRequest.bearerToken(bearer.token)),
    ),
  );
  return newestFirst(list.models.map((m) => [m.created ?? 0, m.id] as const));
});
