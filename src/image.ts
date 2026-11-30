import { Schema } from "effect";
import * as Base64 from "effect/encoding/Base64";
import { Result } from "effect";

/** Output quality tier. Providers that do not support a tier reject or remap it. */
export const Quality = Schema.Literals(["low", "medium", "high", "auto"]);
export type Quality = typeof Quality.Type;

/** Background treatment for providers that can render transparency. */
export const Background = Schema.Literals(["transparent", "opaque", "auto"]);
export type Background = typeof Background.Type;

/** Encoded file format of the generated image (raster providers; Quiver always returns SVG). */
export const OutputFormat = Schema.Literals(["png", "jpeg", "webp"]);
export type OutputFormat = typeof OutputFormat.Type;

const described = <S extends Schema.Top>(schema: S, description: string) =>
  Schema.optionalKey(schema.annotate({ description }));

/**
 * Generation settings shared by every provider.
 *
 * Each provider maps the settings it understands onto its own API and reports the rest
 * as ignored, so one request shape works everywhere.
 */
export const ImageSettingsFields = {
  n: described(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })), "Number of images to generate."),
  size: described(Schema.String, 'Pixel size such as "1024x1024", "1536x1024" or "auto" (OpenAI, Codex, fal).'),
  aspect_ratio: described(Schema.String, 'Aspect ratio such as "1:1", "16:9" or "9:16" (xAI, Gemini, fal).'),
  resolution: described(Schema.String, 'Resolution tier such as "1k", "2k" or "4k" (xAI, Gemini, fal).'),
  quality: described(Quality, "Quality tier."),
  background: described(Background, "Background treatment (OpenAI, Codex)."),
  output_format: described(OutputFormat, "File format of the result (OpenAI, fal)."),
  output_compression: described(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
    "Compression level 0-100 for jpeg and webp output (OpenAI).",
  ),
  seed: described(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), "Seed for reproducible results (fal)."),
  negative_prompt: described(Schema.String, "What the image should not contain (fal)."),
  extra: described(
    Schema.Record(Schema.String, Schema.Unknown),
    "Provider-specific request fields merged verbatim into the request body, for any option this server does not model.",
  ),
};

export const ImageSettings = Schema.Struct(ImageSettingsFields);
export interface ImageSettings extends Schema.Schema.Type<typeof ImageSettings> {}

/** One field of {@link ImageSettings}, used to report which settings a provider honours. */
export const SETTINGS = [
  "n",
  "size",
  "aspect_ratio",
  "resolution",
  "quality",
  "background",
  "output_format",
  "output_compression",
  "seed",
  "negative_prompt",
] as const;
export type Setting = (typeof SETTINGS)[number];

/** Fills every unset field from `defaults`; `extra` keys set in `settings` win over the defaults. */
export const withDefaults = (settings: ImageSettings, defaults: ImageSettings): ImageSettings => {
  const merged: Record<string, unknown> = {};
  for (const key of SETTINGS) {
    const value = settings[key] ?? defaults[key];
    if (value !== undefined) merged[key] = value;
  }
  const extra = { ...defaults.extra, ...settings.extra };
  if (Object.keys(extra).length > 0) merged.extra = extra;
  return merged as ImageSettings;
};

/** Settings that carry a value. */
export const present = (settings: ImageSettings): Setting[] =>
  SETTINGS.filter((key) => settings[key] !== undefined);

/** Number of images requested, at least one. */
export const count = (settings: ImageSettings): number => Math.max(settings.n ?? 1, 1);

export const isEmpty = (settings: ImageSettings): boolean =>
  present(settings).length === 0 && Object.keys(settings.extra ?? {}).length === 0;

/** An image passed to the provider as an edit target or reference. */
export interface InputImage {
  readonly data: Uint8Array;
  readonly mimeType: string;
}

/** A fully resolved request handed to a provider. */
export interface ImageRequest {
  readonly prompt: string;
  readonly model: string;
  readonly settings: ImageSettings;
  readonly inputImages: ReadonlyArray<InputImage>;
}

/** One image returned by a provider. */
export interface GeneratedImage {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly revisedPrompt?: string | undefined;
}

export const toBase64 = (data: Uint8Array): string => Base64.encode(data);

export const dataUri = (image: InputImage): string => `data:${image.mimeType};base64,${toBase64(image.data)}`;

/** Decodes base64, or `undefined` when it is not valid base64. */
export const fromBase64 = (b64: string): Uint8Array | undefined => {
  const decoded = Base64.decode(b64.trim());
  return Result.isSuccess(decoded) ? decoded.success : undefined;
};

/** Builds a generated image from its bytes, sniffing the format when the provider does not state it. */
export const generatedImage = (data: Uint8Array, mimeType?: string | undefined): GeneratedImage => ({
  data,
  mimeType: mimeType ?? sniffMime(data) ?? "image/png",
});

/** Detects common image formats from their magic bytes. */
export const sniffMime = (data: Uint8Array): string | undefined => {
  if (isSvg(data)) return "image/svg+xml";
  const starts = (...bytes: number[]) => bytes.every((byte, i) => data[i] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x52, 0x49, 0x46, 0x46) && ascii(data.subarray(8, 12)) === "WEBP") return "image/webp";
  if (ascii(data.subarray(0, 4)) === "GIF8") return "image/gif";
  return undefined;
};

const ascii = (bytes: Uint8Array) => String.fromCharCode(...bytes);

/**
 * SVG is text, so it is recognised by an `<svg` root near the start, after any XML
 * declaration, comments, or whitespace.
 */
const isSvg = (data: Uint8Array): boolean => {
  const text = new TextDecoder().decode(data.subarray(0, 1024)).replace(/^\uFEFF/, "").trimStart();
  return (text.startsWith("<svg") || text.startsWith("<?xml") || text.startsWith("<!--")) && text.includes("<svg");
};

/** File extension for an image MIME type. */
export const extensionFor = (mimeType: string): string => {
  switch (mimeType) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/svg+xml":
      return "svg";
    default:
      return "png";
  }
};
