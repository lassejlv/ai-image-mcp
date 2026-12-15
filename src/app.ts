//! The generation pipeline shared by the MCP tools and the dashboard.

import { Effect, Schema } from "effect";

import { withContext } from "./http.ts";
import { type GeneratedImage, ImageSettingsFields, type Setting } from "./image.ts";
import { ImageLinks, loadInput } from "./media.ts";
import { Registry } from "./providers/index.ts";
import { Storage } from "./storage.ts";

/** Arguments of the `generate_image` tool. */
export const GenerateImageArgs = Schema.Struct({
  prompt: Schema.String.annotate({ description: "What to create, or the change to make to the input images." }),
  provider: Schema.optionalKey(
    Schema.String.annotate({
      description: "Provider name from list_providers. Defaults to the configured default provider.",
    }),
  ),
  model: Schema.optionalKey(
    Schema.String.annotate({ description: "Model id. Defaults to the provider's default model." }),
  ),
  input_images: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({
      description:
        "Images to edit or use as references: http(s) URLs (including image URLs this server returned) or data URIs.",
    }),
  ),
  include_image_data: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Return the image data in the result as well as saving it. Defaults to the server setting.",
    }),
  ),
  ...ImageSettingsFields,
});
export interface GenerateImageArgs extends Schema.Schema.Type<typeof GenerateImageArgs> {}

/** One saved result image. */
export interface OutputImage {
  readonly id: number;
  readonly url: string;
  readonly mime_type: string;
  readonly bytes: number;
  readonly revised_prompt?: string;
}

/** The result of one `generate_image` call. */
export interface Outcome {
  readonly provider: string;
  readonly model: string;
  readonly images: ReadonlyArray<OutputImage>;
  /** Requested settings the provider does not support, which were not applied. */
  readonly ignored_settings?: ReadonlyArray<Setting>;
}

export const generate = Effect.fn("App.generate")(function* (args: GenerateImageArgs, inlineByDefault: boolean) {
  const registry = yield* Registry;
  const storage = yield* Storage;
  const links = yield* ImageLinks;

  const { prompt, provider, model, input_images = [], include_image_data, ...settings } = args;
  const entry = yield* registry.get(provider);
  const inputImages = yield* Effect.forEach(input_images, (source) =>
    loadInput(source).pipe(withContext(`loading ${source.length > 80 ? `${source.slice(0, 80)}…` : source}`)),
  );
  const generation = yield* registry.generate(entry, { prompt, model, settings, inputImages });
  const ids = yield* storage.saveImages(
    { provider: generation.provider, model: generation.model, prompt, settings: generation.settings },
    generation.images,
  );
  const images = yield* Effect.forEach(generation.images, (image, i) => {
    const id = ids[i] ?? 0;
    return links.url(id).pipe(
      Effect.map(
        (url): OutputImage => ({
          id,
          url,
          mime_type: image.mimeType,
          bytes: image.data.byteLength,
          ...(image.revisedPrompt ? { revised_prompt: image.revisedPrompt } : {}),
        }),
      ),
    );
  });
  const outcome: Outcome = {
    provider: generation.provider,
    model: generation.model,
    images,
    ...(generation.ignored.length > 0 ? { ignored_settings: generation.ignored } : {}),
  };
  const inline: ReadonlyArray<GeneratedImage> = (include_image_data ?? inlineByDefault) ? generation.images : [];
  return { outcome, inline };
});

/** A short human-readable report of what was generated and where it was saved. */
export const summary = (outcome: Outcome): string => {
  const count = outcome.images.length;
  const lines = [`Generated ${count} image${count === 1 ? "" : "s"} with ${outcome.provider} (${outcome.model}):`];
  for (const image of outcome.images) {
    lines.push(`- ${image.url}`);
    if (image.revised_prompt) lines.push(`  revised prompt: ${image.revised_prompt}`);
  }
  if (outcome.ignored_settings?.length) {
    lines.push(`Not supported by ${outcome.provider}, so not applied: ${outcome.ignored_settings.join(", ")}`);
  }
  return lines.join("\n");
};
