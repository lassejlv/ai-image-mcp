//! OAuth tokens for subscription logins and the token-endpoint responses they come from.

import { Effect, Result, Schema } from "effect";
import * as Base64Url from "effect/encoding/Base64Url";

import { AppError } from "../http.ts";

/** Seconds before expiry at which a token counts as expired, so a request never races it. */
const EXPIRY_SKEW_SECS = 120;

/** An OAuth grant: the short-lived access token and what is needed to renew it. */
export const OAuthTokens = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  id_token: Schema.optionalKey(Schema.String),
  /** Unix seconds; used when the access token is not a JWT with an `exp` claim. */
  expires_at: Schema.optionalKey(Schema.Number),
});
export interface OAuthTokens extends Schema.Schema.Type<typeof OAuthTokens> {}

/** The fields of an OAuth token-endpoint response this server uses. */
export const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.optionalKey(Schema.NullOr(Schema.String)),
  id_token: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expires_in: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});
export interface TokenResponse extends Schema.Schema.Type<typeof TokenResponse> {}

export const nowSecs = (): number => Math.floor(Date.now() / 1000);

/**
 * Builds tokens from a token-endpoint response, keeping `previous` values the response
 * omits (refresh tokens are not always rotated).
 */
export const fromResponse = (
  response: TokenResponse,
  previous?: OAuthTokens,
): Effect.Effect<OAuthTokens, AppError> => {
  const refreshToken = response.refresh_token || previous?.refresh_token;
  if (!refreshToken) {
    return Effect.fail(new AppError({ message: "token response did not include a refresh token" }));
  }
  const idToken = response.id_token ?? previous?.id_token;
  return Effect.succeed({
    access_token: response.access_token,
    refresh_token: refreshToken,
    ...(idToken ? { id_token: idToken } : {}),
    ...(response.expires_in != null ? { expires_at: nowSecs() + response.expires_in } : {}),
  });
};

const expiry = (tokens: OAuthTokens): number | undefined => {
  const exp = jwtClaims(tokens.access_token)?.exp;
  return typeof exp === "number" ? exp : tokens.expires_at;
};

export const expiresSoon = (tokens: OAuthTokens): boolean => {
  const exp = expiry(tokens);
  return exp !== undefined && exp - nowSecs() <= EXPIRY_SKEW_SECS;
};

/** The ChatGPT workspace id carried in the token claims. */
export const accountId = (tokens: OAuthTokens): string | undefined => {
  for (const token of [tokens.access_token, tokens.id_token]) {
    const auth = token ? jwtClaims(token)?.["https://api.openai.com/auth"] : undefined;
    if (auth !== null && typeof auth === "object") {
      const id = (auth as Record<string, unknown>).chatgpt_account_id;
      if (typeof id === "string") return id;
    }
  }
  return undefined;
};

/** Decodes a JWT payload without verifying it; used only for expiry and account metadata. */
export const jwtClaims = (token: string): Record<string, unknown> | undefined => {
  const payload = token.split(".")[1];
  if (payload === undefined) return undefined;
  const decoded = Base64Url.decodeString(payload.replace(/=+$/, ""));
  if (Result.isFailure(decoded)) return undefined;
  try {
    const claims: unknown = JSON.parse(decoded.success);
    return claims !== null && typeof claims === "object" ? (claims as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};
