//! The server configuration: providers, their defaults, and output settings, read from the
//! `AI_IMAGE_MCP_CONFIG` variable.

import { Context, Effect, Layer, Schema } from "effect";

import { Bindings } from "./env.ts";
import { AppError } from "./http.ts";
import { ImageSettings } from "./image.ts";
import { ALL_KINDS, ProviderKind } from "./providers/kinds.ts";

/** How a provider authenticates. */
export const AuthMode = Schema.Literals(["auto", "oauth", "api-key"]);
export type AuthMode = typeof AuthMode.Type;

/** One entry under `providers`. */
export const ProviderConfig = Schema.Struct({
  type: ProviderKind,
  /** Model used when a request names none. */
  model: Schema.optionalKey(Schema.String),
  /** API root, for proxies or OpenAI-compatible services. */
  base_url: Schema.optionalKey(Schema.String),
  auth: Schema.optionalKey(AuthMode),
  /** API key in the config itself. Prefer a secret named by `api_key_env`. */
  api_key: Schema.optionalKey(Schema.String),
  /** Secret or variable holding the API key. */
  api_key_env: Schema.optionalKey(Schema.String),
  /** Request timeout in seconds. */
  timeout_secs: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
  /** Settings applied to every request unless the request overrides them. */
  defaults: Schema.optionalKey(ImageSettings),
});
export interface ProviderConfig extends Schema.Schema.Type<typeof ProviderConfig> {}

export const ConfigFile = Schema.Struct({
  /** Provider used when a request names none. Defaults to the first connected provider. */
  default_provider: Schema.optionalKey(Schema.String),
  output: Schema.optionalKey(
    Schema.Struct({
      /** Return image data inline in tool results, in addition to saving it. */
      inline_images: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** Named providers, in priority order. When empty, every built-in provider is offered. */
  providers: Schema.optionalKey(Schema.Record(Schema.String, ProviderConfig)),
});
export interface ConfigFile extends Schema.Schema.Type<typeof ConfigFile> {}

const ALLOWED_AUTH: Record<ProviderKind, ReadonlyArray<AuthMode>> = {
  xai: ["auto", "oauth", "api-key"],
  codex: ["auto", "oauth"],
  openai: ["auto", "api-key"],
  gemini: ["auto", "api-key"],
  fal: ["auto", "api-key"],
  quiver: ["auto", "api-key"],
};

/**
 * Parses and validates the configuration. Accepts the object itself or JSON text, and
 * rejects unknown keys so typos fail loudly.
 */
export const parseConfig = Effect.fn("Config.parse")(function* (raw: unknown) {
  let value: unknown = raw ?? {};
  if (typeof raw === "string") {
    const text = raw;
    value = yield* Effect.try({
      try: (): unknown => (text.trim() === "" ? {} : JSON.parse(text)),
      catch: (cause) => new AppError({ message: `AI_IMAGE_MCP_CONFIG is not valid JSON: ${String(cause)}` }),
    });
  }
  const config = yield* Schema.decodeUnknownEffect(ConfigFile)(value, { onExcessProperty: "error" }).pipe(
    Effect.mapError((error) => new AppError({ message: `invalid AI_IMAGE_MCP_CONFIG: ${error.message}` })),
  );
  const providers = config.providers ?? {};
  if (
    config.default_provider !== undefined &&
    Object.keys(providers).length > 0 &&
    !(config.default_provider in providers)
  ) {
    return yield* new AppError({
      message: `default_provider "${config.default_provider}" is not defined under providers`,
    });
  }
  for (const [name, provider] of Object.entries(providers)) {
    const auth = provider.auth ?? "auto";
    if (!ALLOWED_AUTH[provider.type].includes(auth)) {
      return yield* new AppError({
        message: `in providers.${name}: auth = "${auth}" is not supported by type = "${provider.type}"`,
      });
    }
    if (provider.type === "codex" && (provider.api_key !== undefined || provider.api_key_env !== undefined)) {
      return yield* new AppError({
        message: `in providers.${name}: type = "codex" uses a ChatGPT login, not an API key; use type = "openai" for API keys`,
      });
    }
  }
  return config;
});

/** The configured providers, or one of each built-in type when none are configured. */
export const providerConfigs = (config: ConfigFile): Array<[string, ProviderConfig]> => {
  const providers = Object.entries(config.providers ?? {});
  return providers.length > 0 ? providers : ALL_KINDS.map((kind) => [kind, { type: kind }]);
};

export class AppConfig extends Context.Service<AppConfig, ConfigFile>()("ai-image-mcp/AppConfig") {}

export const layer = Layer.effect(
  AppConfig,
  Effect.gen(function* () {
    const env = yield* Bindings;
    return yield* parseConfig(env.AI_IMAGE_MCP_CONFIG);
  }),
);
