//! Loading input images from URLs, data URIs, and this server's own saved images.

import { Effect, Option, Stream } from "effect";

import { PublicUrl } from "./env.ts";
import { AppError, downloadImage, fail } from "./http.ts";
import { fromBase64, type InputImage, sniffMime } from "./image.ts";
import { Storage } from "./storage.ts";

/** Where the dashboard serves saved images, relative to the public URL. */
export const IMAGE_PATH = "/dashboard/images/";

export const imageUrl = (publicUrl: string, id: number): string => `${publicUrl}${IMAGE_PATH}${id}`;

/**
 * Loads an input image from an http(s) URL or a `data:` URI. URLs of images this server
 * saved are read from storage directly, since the dashboard serves them only after sign-in.
 */
export const loadInput = Effect.fn("Media.loadInput")(function* (raw: string) {
  const source = raw.trim();
  if (source.startsWith("data:")) {
    const comma = source.indexOf(",");
    if (comma < 0) return yield* fail("malformed data URI");
    const data = fromBase64(source.slice(comma + 1));
    if (data === undefined) return yield* fail("invalid base64 in data URI");
    const declared = source.slice("data:".length, comma).split(";")[0];
    return yield* toInput(data, declared || undefined, "data URI");
  }
  if (!/^https?:\/\//.test(source)) {
    return yield* fail("input images must be http(s) URLs or data URIs; this server cannot read local files");
  }
  const publicUrl = yield* PublicUrl;
  if (source.startsWith(`${publicUrl}${IMAGE_PATH}`)) {
    const storage = yield* Storage;
    const file = yield* storage.readImage(source.slice(publicUrl.length + IMAGE_PATH.length));
    if (Option.isNone(file)) return yield* fail(`no saved image at ${source}`);
    const data = yield* Stream.fromReadableStream({
      evaluate: () => file.value.body,
      onError: (cause) => new AppError({ message: `reading ${source} failed: ${String(cause)}` }),
    }).pipe(Stream.mkUint8Array);
    return yield* toInput(data, file.value.mimeType, source);
  }
  const image = yield* downloadImage(source);
  return { data: image.data, mimeType: image.mimeType } satisfies InputImage;
});

const toInput = (data: Uint8Array, declared: string | undefined, origin: string) => {
  const mimeType = sniffMime(data) ?? (declared?.startsWith("image/") ? declared : undefined);
  return mimeType === undefined
    ? fail(`${origin} is not a PNG, JPEG, WebP, GIF or SVG image`)
    : Effect.succeed<InputImage>({ data, mimeType });
};
