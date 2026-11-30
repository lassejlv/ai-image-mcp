//! The configured providers and the registry that routes requests to them.

import { Context, Duration, Effect, Layer, Option } from "effect";

import { type AuthMethod, type Credential, status } from "../auth/index.ts";
import { AppConfig, type ProviderConfig, providerConfigs } from "../config.ts";
import { AppError, type Failure, withContext } from "../http.ts";
import {
  type GeneratedImage,
  type ImageRequest,
  type ImageSettings,
  type InputImage,
  type Setting,
  count,
  isEmpty,
  present,
  withDefaults,
} from "../image.ts";
import type { Client, Deps } from "./client.ts";
import * as codex from "./codex.ts";
import * as fal from "./fal.ts";
import * as gemini from "./gemini.ts";
import { KINDS, type ProviderKind } from "./kinds.ts";
import * as openai from "./openai.ts";
import * as quiver from "./quiver.ts";
import * as xai from "./xai.ts";

/** How long a fetched model list is reused before asking the provider again. */
const MODELS_TTL = Duration.minutes(10);
/** How long listing models may take before the fallback list is shown instead. */
const MODELS_TIMEOUT = Duration.seconds(10);
/** Default request timeout; high-quality generations can take minutes. */
const DEFAULT_TIMEOUT_SECS = 300;
/** The most images any provider accepts per request. */
export const MAX_IMAGES = 10;

interface Implementation {
  readonly generate: (client: Client, request: ImageRequest) => Effect.Effect<GeneratedImage[], Failure, Deps>;
  /** The provider's current image models from its own API; absent when it has no listing. */
  readonly models?: (client: Client) => Effect.Effect<string[], Failure, Deps>;
}

const IMPLEMENTATIONS: Record<ProviderKind, Implementation> = { xai, codex, openai, gemini, fal, quiver };

/** A configured provider plus the defaults it was configured with. */
export interface Entry {
  readonly name: string;
  readonly kind: ProviderKind;
  readonly model: string;
  readonly defaults: ImageSettings;
  readonly client: Client;
}

/** What a finished generation produced. */
export interface Generation {
  readonly provider: string;
  readonly model: string;
  readonly images: ReadonlyArray<GeneratedImage>;
  /** The settings sent, after applying the provider's defaults. */
  readonly settings: ImageSettings;
  /** Requested settings this provider does not support and therefore did not apply. */
  readonly ignored: ReadonlyArray<Setting>;
}

/** A provider's capabilities and connection state, as shown to clients. */
export interface ProviderInfo {
  readonly name: string;
  readonly type: ProviderKind;
  readonly ready: boolean;
  readonly auth: string;
  readonly auth_method?: AuthMethod;
  /** The dashboard login that connects this provider, if any. */
  readonly login?: "xai" | "codex";
  readonly default: boolean;
  readonly default_model: string;
  /** Image models to choose from, newest first where the provider says. */
  readonly models: ReadonlyArray<string>;
  /** Whether `models` came from the provider's API rather than the built-in fallback. */
  readonly models_live: boolean;
  readonly settings: ReadonlyArray<Setting>;
  readonly max_input_images: number;
  readonly defaults?: ImageSettings;
}

export interface RegistryShape {
  /** Looks up a provider by name, or the default when `name` is empty. */
  readonly get: (name: string | undefined) => Effect.Effect<Entry, AppError>;
  readonly infos: Effect.Effect<ReadonlyArray<ProviderInfo>>;
  /** Validates and sends one request, applying the provider's configured defaults. */
  readonly generate: (
    entry: Entry,
    request: {
      readonly prompt: string;
      readonly model: string | undefined;
      readonly settings: ImageSettings;
      readonly inputImages: ReadonlyArray<InputImage>;
    },
  ) => Effect.Effect<Generation, AppError>;
}

export class Registry extends Context.Service<Registry, RegistryShape>()("ai-image-mcp/Registry") {}

/**
 * Model lists fetched from providers, per Worker isolate. Plain data only, so nothing here
 * outlives the request that produced it in a way the runtime forbids.
 */
const modelsCache = new Map<string, { readonly fetchedAt: number; readonly models: ReadonlyArray<string> }>();

const credentials = (config: ProviderConfig): { credentials: Credential[]; setupHint: string } => {
  const kind = config.type;
  const env = config.api_key_env ?? KINDS[kind].apiKeyEnv;
  const apiKey: Credential = { kind: "api_key", env, literal: config.api_key };
  const auth = config.auth ?? "auto";
  switch (kind) {
    case "xai": {
      const oauth: Credential = { kind: "oauth", issuer: "xai" };
      if (auth === "oauth") return { credentials: [oauth], setupHint: "connect xAI in the dashboard" };
      if (auth === "api-key") return { credentials: [apiKey], setupHint: `set ${env}` };
      return { credentials: [oauth, apiKey], setupHint: `connect xAI in the dashboard or set ${env}` };
    }
    case "codex":
      return {
        credentials: [{ kind: "oauth", issuer: "chatgpt" }],
        setupHint: "connect ChatGPT in the dashboard",
      };
    default:
      return { credentials: [apiKey], setupHint: `set ${env}` };
  }
};

const entry = (name: string, config: ProviderConfig): Entry => {
  const kind = config.type;
  const { credentials: creds, setupHint } = credentials(config);
  return {
    name,
    kind,
    model: config.model ?? KINDS[kind].fallbackModels[0],
    defaults: config.defaults ?? {},
    client: {
      name,
      baseUrl: config.base_url ?? KINDS[kind].baseUrl,
      auth: { credentials: creds, setupHint },
      timeout: Duration.seconds(config.timeout_secs ?? DEFAULT_TIMEOUT_SECS),
    },
  };
};

export const layer = Layer.effect(
  Registry,
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const context = yield* Effect.context<Deps>();
    const entries = providerConfigs(config).map(([name, provider]) => entry(name, provider));
    const withDeps = <A, E>(effect: Effect.Effect<A, E, Deps>) => Effect.provideContext(effect, context);

    const isReady = (e: Entry) => withDeps(status(e.client.auth)).pipe(Effect.map((s) => s.method !== undefined));

    /** The configured default, else the first provider that is connected. */
    const defaultName = Effect.gen(function* () {
      if (config.default_provider !== undefined) return Option.some(config.default_provider);
      for (const e of entries) {
        if (yield* isReady(e)) return Option.some(e.name);
      }
      return Option.none<string>();
    });

    const get = Effect.fn("Registry.get")(function* (name: string | undefined) {
      const wanted = name?.trim() ? Option.some(name) : yield* defaultName;
      if (Option.isNone(wanted)) {
        return yield* new AppError({
          message: "no provider is connected; connect xAI or ChatGPT in the dashboard, or set an API key",
        });
      }
      const found = entries.find((e) => e.name === wanted.value);
      if (found === undefined) {
        return yield* new AppError({
          message: `unknown provider "${wanted.value}"; configured providers: ${entries.map((e) => e.name).join(", ")}`,
        });
      }
      return found;
    });

    /** The provider's model list, fetched live when it is connected and cached for a while. */
    const models = (e: Entry, ready: boolean) =>
      Effect.gen(function* () {
        const fallback = { models: [...KINDS[e.kind].fallbackModels], live: false };
        const list = IMPLEMENTATIONS[e.kind].models;
        if (list === undefined || (!ready && e.kind !== "fal")) return fallback;
        const key = `${e.name}\u0000${e.client.baseUrl}`;
        const cached = modelsCache.get(key);
        if (cached && Date.now() - cached.fetchedAt < Duration.toMillis(MODELS_TTL)) {
          return { models: [...cached.models], live: true };
        }
        const fetched = yield* withDeps(list(e.client)).pipe(
          Effect.timeoutOption(MODELS_TIMEOUT),
          Effect.tapError((error) => Effect.logWarning(`listing models for ${e.name} failed: ${error.message}`)),
          Effect.orElseSucceed(() => Option.none<string[]>()),
        );
        if (Option.isNone(fetched) || fetched.value.length === 0) return fallback;
        modelsCache.set(key, { fetchedAt: Date.now(), models: fetched.value });
        return { models: fetched.value, live: true };
      });

    const info = (e: Entry, isDefault: boolean) =>
      Effect.gen(function* () {
        const auth = yield* withDeps(status(e.client.auth));
        const ready = auth.method !== undefined;
        const listed = yield* models(e, ready);
        const kind = KINDS[e.kind];
        return {
          name: e.name,
          type: e.kind,
          ready,
          auth: auth.detail,
          ...(auth.method ? { auth_method: auth.method } : {}),
          ...(kind.login ? { login: kind.login } : {}),
          default: isDefault,
          default_model: e.model,
          models: listed.models,
          models_live: listed.live,
          settings: kind.settings,
          max_input_images: kind.maxInputImages,
          ...(isEmpty(e.defaults) ? {} : { defaults: e.defaults }),
        } satisfies ProviderInfo;
      });

    const infos = Effect.gen(function* () {
      const defaultProvider = yield* defaultName;
      return yield* Effect.forEach(
        entries,
        (e) => info(e, Option.contains(defaultProvider, e.name)),
        { concurrency: "unbounded" },
      );
    });

    const generate = Effect.fn("Registry.generate")(function* (
      e: Entry,
      request: Parameters<RegistryShape["generate"]>[1],
    ) {
      if (request.prompt.trim() === "") return yield* new AppError({ message: "prompt must not be empty" });
      const settings = withDefaults(request.settings, e.defaults);
      const kind = KINDS[e.kind];
      if (count(settings) > MAX_IMAGES) {
        return yield* new AppError({ message: `n must be between 1 and ${MAX_IMAGES}, got ${count(settings)}` });
      }
      if (request.inputImages.length > kind.maxInputImages) {
        return yield* new AppError({
          message: `${e.name} accepts at most ${kind.maxInputImages} input images, got ${request.inputImages.length}`,
        });
      }
      const ignored = present(settings).filter((s) => !kind.settings.includes(s));
      const model = request.model?.trim() ? request.model : e.model;
      const images = yield* withDeps(
        IMPLEMENTATIONS[e.kind].generate(e.client, {
          prompt: request.prompt,
          model,
          settings,
          inputImages: request.inputImages,
        }),
      ).pipe(withContext(`${e.name} (${model}) failed`));
      if (images.length === 0) return yield* new AppError({ message: `${e.name} returned no images` });
      return { provider: e.name, model, images, settings, ignored } satisfies Generation;
    });

    return Registry.of({ get, infos, generate });
  }),
);
