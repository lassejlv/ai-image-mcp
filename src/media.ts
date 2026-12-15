//! Loading input images from URLs, data URIs, and this server's own saved images.

import { Context, Effect, Option, Stream } from "effect";

import { PublicUrl } from "./env.ts";
import { AppError, downloadImage, fail } from "./http.ts";
import { fromBase64, type InputImage, sniffMime } from "./image.ts";
import type { Signer } from "./oauth/token.ts";
import { Storage } from "./storage.ts";

/** Where saved images are served to anyone holding a signed link, relative to the public URL. */
export const IMAGE_PATH = "/images/";
/** Where the dashboard serves saved images to a signed-in browser. */
const DASHBOARD_IMAGE_PATH = "/dashboard/images/";
/** How long a returned image link keeps working. */
export const IMAGE_LINK_TTL_SECS = 7 * 24 * 60 * 60;

export interface ImageLinksShape {
  /** A URL that serves the saved image's bytes. */
  readonly url: (id: number) => Effect.Effect<string>;
}

/** Builds the links tools return for saved images. */
export class ImageLinks extends Context.Service<ImageLinks, ImageLinksShape>()("ai-image-mcp/ImageLinks") {}

/**
 * Links that serve a saved image's bytes without a dashboard session. With a sign-in each
 * link carries a token signed for that image that expires after {@link IMAGE_LINK_TTL_SECS};
 * without one the server answers only on loopback hosts, so links are plain.
 */
export const imageLinks = (publicUrl: string, signer: Signer | undefined): ImageLinksShape => ({
  url: (id) => {
    const url = `${publicUrl}${IMAGE_PATH}${id}`;
    if (signer === undefined) return Effect.succeed(url);
    const exp = Math.floor(Date.now() / 1000) + IMAGE_LINK_TTL_SECS;
    return signer.sign({ typ: "image", id, exp }).pipe(Effect.map((token) => `${url}?token=${token}`));
  },
});

/** The id in a URL of an image this server saved, from either a signed link or the dashboard. */
const savedImageId = (publicUrl: string, source: string): string | undefined => {
  for (const path of [IMAGE_PATH, DASHBOARD_IMAGE_PATH]) {
    const prefix = `${publicUrl}${path}`;
    if (source.startsWith(prefix)) return source.slice(prefix.length).split(/[?#]/)[0];
  }
  return undefined;
};

/**
 * Loads an input image from an http(s) URL or a `data:` URI. URLs of images this server
 * saved are read from storage directly, so expired links and dashboard URLs work too.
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
  const savedId = savedImageId(publicUrl, source);
  if (savedId !== undefined) {
    const storage = yield* Storage;
    const file = yield* storage.readImage(savedId);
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
