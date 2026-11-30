//! Builds the Effect services one request needs from the Worker's bindings.

import { Layer } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";

import * as Config from "./config.ts";
import { Bindings, type Env, PublicUrl, readVar } from "./env.ts";
import type { AppError } from "./http.ts";
import * as Registry from "./providers/index.ts";
import * as Storage from "./storage.ts";

/** Everything request handlers can use. */
export type Services =
  | Bindings
  | PublicUrl
  | HttpClient.HttpClient
  | Storage.Storage
  | Config.AppConfig
  | Registry.Registry;

/** The base URL clients use: `AI_IMAGE_MCP_PUBLIC_URL`, else the request's origin. */
export const publicUrl = (env: Env, request: Request): string =>
  (readVar(env, "AI_IMAGE_MCP_PUBLIC_URL") ?? new URL(request.url).origin).replace(/\/+$/, "");

/**
 * The request's services. `http` replaces the fetch-based HTTP client, which tests use to
 * stand in for providers.
 */
export const services = (
  env: Env,
  request: Request,
  http: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
): Layer.Layer<Services, AppError> => {
  const base = Layer.mergeAll(
    Layer.succeed(Bindings, env),
    Layer.succeed(PublicUrl, publicUrl(env, request)),
    http,
  );
  const storage = Storage.layer.pipe(Layer.provide(base));
  const config = Config.layer.pipe(Layer.provide(base));
  const registry = Registry.layer.pipe(Layer.provide(Layer.mergeAll(base, storage, config)));
  return Layer.mergeAll(base, storage, config, registry);
};

