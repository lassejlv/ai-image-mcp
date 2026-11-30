//! fal.ai's synchronous endpoint (`fal.run/<model>`), covering its whole model catalog.

import { Effect, Option, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

import { bearer } from "../auth/index.ts";
import { downloadImage, fail, json, jsonBody } from "../http.ts";
import { dataUri, fromBase64, type GeneratedImage, generatedImage, type ImageRequest } from "../image.ts";
import { authorized, type Client, type JsonObject, mergeJson, put, url } from "./client.ts";

const FalImage = Schema.Struct({ url: Schema.String, content_type: Schema.optionalKey(Schema.NullOr(Schema.String)) });

const FalResponse = Schema.Struct({
  images: Schema.optionalKey(Schema.Array(FalImage)),
  image: Schema.optionalKey(Schema.NullOr(FalImage)),
});

/** fal's model catalog lives on its platform API, not on `fal.run`. */
const CATALOG_URL = "https://api.fal.ai/v1/models";
const DEFAULT_RUN_URL = "https://fal.run";
/** Catalog entries to offer; fal returns them in trending order. */
const CATALOG_LIMIT = 50;

/** "1280x720" becomes `{width, height}`; named presets such as "landscape_16_9" pass through. */
export const imageSize = (size: string): unknown => {
  const match = /^\s*(\d+)\s*[xX]\s*(\d+)\s*$/.exec(size);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : size;
};

export const requestBody = (request: ImageRequest): JsonObject => {
  const s = request.settings;
  const body: JsonObject = { prompt: request.prompt };
  put(body, "num_images", s.n);
  put(body, "image_size", s.size === undefined ? undefined : imageSize(s.size));
  put(body, "aspect_ratio", s.aspect_ratio);
  put(body, "resolution", s.resolution);
  put(body, "seed", s.seed);
  put(body, "negative_prompt", s.negative_prompt);
  put(body, "output_format", s.output_format);
  if (request.inputImages.length > 0) body.image_urls = request.inputImages.map(dataUri);
  return mergeJson(body, s.extra);
};

/** fal returns hosted URLs, or data URIs when `sync_mode` is set. */
const fetchImage = Effect.fn("Fal.fetchImage")(function* (image: typeof FalImage.Type) {
  if (!image.url.startsWith("data:")) return yield* downloadImage(image.url);
  const comma = image.url.indexOf(",");
  if (comma < 0) return yield* fail("malformed data URI from fal");
  const data = fromBase64(image.url.slice(comma + 1));
  if (data === undefined) return yield* fail("invalid base64 in fal data URI");
  const declared = image.url.slice("data:".length, comma).split(";")[0];
  return generatedImage(data, declared?.startsWith("image/") ? declared : (image.content_type ?? undefined));
});

export const generate = Effect.fn("Fal.generate")(function* (client: Client, request: ImageRequest) {
  const body = requestBody(request);
  const response = yield* authorized(client, (bearer) =>
    json(
      client.name,
      FalResponse,
      HttpClientRequest.post(url(client, request.model)).pipe(
        HttpClientRequest.setHeader("Authorization", `Key ${bearer.token}`),
        jsonBody(body),
      ),
    ),
  );
  const images: GeneratedImage[] = [];
  for (const image of [...(response.images ?? []), ...(response.image ? [response.image] : [])]) {
    images.push(yield* fetchImage(image));
  }
  return images;
});

const Catalog = Schema.Struct({
  models: Schema.optionalKey(Schema.Array(Schema.Struct({ endpoint_id: Schema.String }))),
});

/**
 * Active text-to-image endpoints from fal's catalog, in fal's trending order. Works without
 * a key; with one, fal allows more requests.
 */
export const models = Effect.fn("Fal.models")(function* (client: Client) {
  const base = client.baseUrl.replace(/\/+$/, "") === DEFAULT_RUN_URL ? CATALOG_URL : url(client, "v1/models");
  let request = HttpClientRequest.get(base).pipe(
    HttpClientRequest.setUrlParams({ category: "text-to-image", status: "active", limit: String(CATALOG_LIMIT) }),
  );
  const key = yield* bearer(client.auth, false).pipe(Effect.option);
  if (Option.isSome(key)) request = HttpClientRequest.setHeader(request, "Authorization", `Key ${key.value.token}`);
  const catalog = yield* json(client.name, Catalog, request);
  return (catalog.models ?? []).map((m) => m.endpoint_id);
});
