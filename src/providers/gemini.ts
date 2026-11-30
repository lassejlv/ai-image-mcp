//! Google Gemini native image generation through `generateContent`.

import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

import { fail, json, jsonBody } from "../http.ts";
import { count, fromBase64, type GeneratedImage, generatedImage, type ImageRequest, toBase64 } from "../image.ts";
import { authorized, type Client, type JsonObject, mergeJson, url } from "./client.ts";

const Part = Schema.Struct({
  text: Schema.optionalKey(Schema.NullOr(Schema.String)),
  inlineData: Schema.optionalKey(Schema.NullOr(Schema.Struct({ mimeType: Schema.String, data: Schema.String }))),
  thought: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
});

export const GenerateContentResponse = Schema.Struct({
  candidates: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        content: Schema.optionalKey(
          Schema.NullOr(Schema.Struct({ parts: Schema.optionalKey(Schema.Array(Part)) })),
        ),
        finishReason: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  promptFeedback: Schema.optionalKey(Schema.Unknown),
});
export type GenerateContentResponse = typeof GenerateContentResponse.Type;

export const requestBody = (request: ImageRequest): JsonObject => {
  const s = request.settings;
  const parts: JsonObject[] = [
    { text: request.prompt },
    ...request.inputImages.map((image) => ({ inlineData: { mimeType: image.mimeType, data: toBase64(image.data) } })),
  ];
  const imageConfig: JsonObject = {};
  if (s.aspect_ratio !== undefined) imageConfig.aspectRatio = s.aspect_ratio;
  if (s.resolution !== undefined) imageConfig.imageSize = s.resolution.toUpperCase();
  const generationConfig: JsonObject = { responseModalities: ["IMAGE"] };
  if (Object.keys(imageConfig).length > 0) generationConfig.imageConfig = imageConfig;
  return mergeJson({ contents: [{ role: "user", parts }], generationConfig }, s.extra);
};

export const extractImages = Effect.fn("Gemini.extractImages")(function* (response: GenerateContentResponse) {
  const images: GeneratedImage[] = [];
  const notes: string[] = [];
  for (const candidate of response.candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      if (part.thought) continue;
      if (part.inlineData) {
        const data = fromBase64(part.inlineData.data);
        if (data === undefined) return yield* fail("Gemini returned an image that was not valid base64");
        images.push(generatedImage(data, part.inlineData.mimeType));
      } else if (part.text) {
        notes.push(part.text);
      }
    }
    if (candidate.finishReason && candidate.finishReason !== "STOP") {
      notes.push(`finish reason ${candidate.finishReason}`);
    }
  }
  if (images.length === 0) {
    if (response.promptFeedback !== undefined) notes.push(`prompt feedback ${JSON.stringify(response.promptFeedback)}`);
    return yield* fail(`Gemini returned no image: ${notes.join("; ")}`);
  }
  return images;
});

/** Gemini returns one image per call, so `n` images take `n` calls. */
export const generate = Effect.fn("Gemini.generate")(function* (client: Client, request: ImageRequest) {
  const body = requestBody(request);
  const path = `models/${request.model}:generateContent`;
  const images: GeneratedImage[] = [];
  for (let i = 0; i < count(request.settings); i++) {
    const response = yield* authorized(client, (bearer) =>
      json(
        client.name,
        GenerateContentResponse,
        HttpClientRequest.post(url(client, path)).pipe(
          HttpClientRequest.setHeader("x-goog-api-key", bearer.token),
          jsonBody(body),
        ),
      ),
    );
    images.push(...(yield* extractImages(response)));
  }
  return images;
});

const ModelPage = Schema.Struct({
  models: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        displayName: Schema.optionalKey(Schema.NullOr(Schema.String)),
        supportedGenerationMethods: Schema.optionalKey(Schema.Array(Schema.String)),
      }),
    ),
  ),
  nextPageToken: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

/**
 * Image-capable models from `GET /models`, following every page. Gemini lists no output
 * modalities, so image models are recognised by name: the `*-image` ids and the Nano
 * Banana family.
 */
export const models = Effect.fn("Gemini.models")(function* (client: Client) {
  const named = (s: string | null | undefined) => /image|banana/i.test(s ?? "");
  const models: string[] = [];
  let pageToken: string | undefined;
  do {
    const request = HttpClientRequest.get(url(client, "models")).pipe(
      HttpClientRequest.setUrlParam("pageSize", "1000"),
      (r) => (pageToken ? HttpClientRequest.setUrlParam(r, "pageToken", pageToken) : r),
    );
    const page = yield* authorized(client, (bearer) =>
      json(client.name, ModelPage, HttpClientRequest.setHeader(request, "x-goog-api-key", bearer.token)),
    );
    for (const m of page.models ?? []) {
      if ((named(m.name) || named(m.displayName)) && m.supportedGenerationMethods?.includes("generateContent")) {
        models.push(m.name.replace(/^models\//, ""));
      }
    }
    pageToken = page.nextPageToken || undefined;
  } while (pageToken);
  return models;
});
