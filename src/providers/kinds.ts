//! The provider types this server speaks and what each one supports.

import { Schema } from "effect";

import type { Setting } from "../image.ts";

/** The API a provider speaks. */
export const ProviderKind = Schema.Literals(["xai", "codex", "openai", "gemini", "fal", "quiver"]);
export type ProviderKind = typeof ProviderKind.Type;

export const ALL_KINDS: ReadonlyArray<ProviderKind> = ProviderKind.literals;

interface KindInfo {
  /**
   * Models offered when the provider's own model list can't be fetched; the first is the
   * default. Any model id the service accepts can be requested.
   */
  readonly fallbackModels: readonly [string, ...string[]];
  /** Settings this provider maps onto its API. */
  readonly settings: ReadonlyArray<Setting>;
  /** How many input images an edit accepts. */
  readonly maxInputImages: number;
  /** The dashboard login that connects this provider type. */
  readonly login?: "xai" | "codex";
  /** Secret holding the API key when the config names none. */
  readonly apiKeyEnv: string;
  readonly baseUrl: string;
}

export const KINDS: Record<ProviderKind, KindInfo> = {
  xai: {
    fallbackModels: ["grok-imagine-image-2.0", "grok-imagine-image-quality", "grok-imagine-image"],
    settings: ["n", "aspect_ratio", "resolution", "quality"],
    maxInputImages: 5,
    login: "xai",
    apiKeyEnv: "XAI_API_KEY",
    baseUrl: "https://api.x.ai/v1",
  },
  codex: {
    fallbackModels: ["gpt-image-2", "gpt-image-2.6-sunburst", "gpt-image-2.6-flare"],
    settings: ["n", "size", "quality", "background"],
    maxInputImages: 5,
    login: "codex",
    apiKeyEnv: "OPENAI_API_KEY",
    baseUrl: "https://chatgpt.com/backend-api/codex",
  },
  openai: {
    fallbackModels: [
      "gpt-image-2.6-flare",
      "gpt-image-2.6-sunburst",
      "gpt-image-2.5-flare",
      "gpt-image-2.5-sunburst",
      "gpt-image-2",
    ],
    settings: ["n", "size", "quality", "background", "output_format", "output_compression"],
    maxInputImages: 16,
    apiKeyEnv: "OPENAI_API_KEY",
    baseUrl: "https://api.openai.com/v1",
  },
  gemini: {
    fallbackModels: ["gemini-nano-banana-2.1", "gemini-3-pro-image", "gemini-3.1-flash-lite-image"],
    settings: ["n", "aspect_ratio", "resolution"],
    maxInputImages: 14,
    apiKeyEnv: "GEMINI_API_KEY",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
  },
  fal: {
    fallbackModels: [
      "google/nano-banana-2.1",
      "blackforestlabs/flux-3/text-to-image",
      "fal-ai/nano-banana-pro",
      "fal-ai/flux/dev",
    ],
    settings: ["n", "size", "aspect_ratio", "resolution", "seed", "negative_prompt", "output_format"],
    maxInputImages: 10,
    apiKeyEnv: "FAL_KEY",
    baseUrl: "https://fal.run",
  },
  quiver: {
    fallbackModels: ["arrow-2", "arrow-2-telos"],
    settings: ["n"],
    maxInputImages: 14,
    apiKeyEnv: "QUIVERAI_API_KEY",
    baseUrl: "https://api.quiver.ai/v1",
  },
};
