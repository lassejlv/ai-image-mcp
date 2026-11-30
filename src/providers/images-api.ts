//! The OpenAI Images API response shape, shared by OpenAI, xAI, and the Codex backend.

import { Effect, Schema } from "effect";

import { downloadImage, fail } from "../http.ts";
import { fromBase64, type GeneratedImage, generatedImage } from "../image.ts";

const ImageItem = Schema.Struct({
  b64_json: Schema.optionalKey(Schema.NullOr(Schema.String)),
  url: Schema.optionalKey(Schema.NullOr(Schema.String)),
  revised_prompt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  mime_type: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export const ImagesResponse = Schema.Struct({
  data: Schema.optionalKey(Schema.Array(ImageItem)),
  output_format: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type ImagesResponse = typeof ImagesResponse.Type;

const FORMAT_MIME: Record<string, string> = {
  png: "image/png",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

/** Decodes inline images and downloads URL results. */
export const intoImages = Effect.fn("ImagesApi.intoImages")(function* (response: ImagesResponse) {
  const formatMime = response.output_format ? FORMAT_MIME[response.output_format] : undefined;
  const images: GeneratedImage[] = [];
  for (const item of response.data ?? []) {
    let image: GeneratedImage;
    if (item.b64_json) {
      const data = fromBase64(item.b64_json);
      if (data === undefined) return yield* fail("an image in the response was not valid base64");
      image = generatedImage(data, item.mime_type ?? formatMime);
    } else if (item.url) {
      image = yield* downloadImage(item.url);
    } else {
      return yield* fail("an image in the response had neither b64_json nor url");
    }
    images.push({ ...image, revisedPrompt: item.revised_prompt ?? undefined });
  }
  return images;
});
