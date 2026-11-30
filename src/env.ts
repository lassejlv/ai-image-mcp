//! The Worker's bindings and variables.

import { Context } from "effect";

export interface Env {
  /** Saved logins, image metadata, and redeemed OAuth codes. */
  readonly DB: D1Database;
  /** Generated image bytes. */
  readonly IMAGES: R2Bucket;
  /** The dashboard and sign-in page assets in `public/`. */
  readonly ASSETS: Fetcher;
  /** Providers and defaults, as a JSON object or a JSON string. */
  readonly AI_IMAGE_MCP_CONFIG?: unknown;
  readonly AI_IMAGE_MCP_AUTH_USERNAME?: string;
  readonly AI_IMAGE_MCP_AUTH_PASSWORD?: string;
  readonly AI_IMAGE_MCP_AUTH_SECRET?: string;
  /** The URL clients reach the Worker at. Defaults to the origin of each request. */
  readonly AI_IMAGE_MCP_PUBLIC_URL?: string;
  /** API keys, under the names providers read them from (`XAI_API_KEY`, `FAL_KEY`, ...). */
  readonly [name: string]: unknown;
}

/** The current request's bindings. */
export class Bindings extends Context.Service<Bindings, Env>()("ai-image-mcp/Bindings") {}

/** The URL clients reach this server at, without a trailing slash. */
export class PublicUrl extends Context.Service<PublicUrl, string>()("ai-image-mcp/PublicUrl") {}

/** A non-empty string variable or secret, else `undefined`. */
export const readVar = (env: Env, name: string): string | undefined => {
  const value = env[name];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
};
