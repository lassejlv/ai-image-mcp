//! xAI OAuth: the device-code flow that turns a SuperGrok or X Premium+ subscription
//! into a bearer token for `api.x.ai`.

import { Effect, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { AppError, decodeJson, fail, json, send } from "../http.ts";
import { type DeviceSession, PollResult } from "./device.ts";
import { fromResponse, nowSecs, type OAuthTokens, TokenResponse } from "./tokens.ts";

const ISSUER = "https://auth.x.ai";
/** xAI's public OAuth client for coding agents; device-code public clients have no secret. */
const CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const SCOPE = "openid profile email offline_access grok-cli:access api:access";
const SERVICE = "xAI auth";

const Discovery = Schema.Struct({
  token_endpoint: Schema.String,
  device_authorization_endpoint: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const DeviceCode = Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  verification_uri_complete: Schema.optionalKey(Schema.NullOr(Schema.String)),
  interval: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  expires_in: Schema.optionalKey(Schema.NullOr(Schema.Number)),
});

const OAuthErrorBody = Schema.Struct({ error: Schema.String });

/** Starts the RFC 8628 device-code flow against `auth.x.ai`. */
export const start = Effect.fn("xai.start")(function* () {
  const discovery = yield* discover();
  const endpoint = discovery.device_authorization_endpoint ?? `${ISSUER}/oauth2/device/code`;
  yield* ensureXaiHttps(endpoint);
  const device = yield* json(
    SERVICE,
    DeviceCode,
    HttpClientRequest.post(endpoint).pipe(HttpClientRequest.bodyUrlParams({ client_id: CLIENT_ID, scope: SCOPE })),
  );
  const interval = Math.max(device.interval ?? 5, 1);
  return {
    prompt: {
      verification_uri: device.verification_uri_complete ?? device.verification_uri,
      user_code: device.user_code,
    },
    device_code: device.device_code,
    interval,
    expires_at: nowSecs() + (device.expires_in ?? 900),
    next_poll_at: nowSecs() + interval,
  } satisfies DeviceSession;
});

/** Asks the token endpoint once whether the person has approved the login. */
export const poll = Effect.fn("xai.poll")(function* (session: DeviceSession) {
  const discovery = yield* discover();
  const client = yield* HttpClient.HttpClient;
  const response = yield* client
    .execute(
      HttpClientRequest.post(discovery.token_endpoint).pipe(
        HttpClientRequest.bodyUrlParams({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: CLIENT_ID,
          device_code: session.device_code,
        }),
      ),
    )
    .pipe(Effect.mapError((error) => new AppError({ message: `${SERVICE} request failed: ${error.message}` })));
  if (response.status >= 200 && response.status < 300) {
    const body = yield* decodeJson(SERVICE, TokenResponse, response);
    return PollResult.Approved({ tokens: yield* fromResponse(body) });
  }
  const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
  const error = Schema.decodeUnknownOption(Schema.fromJsonString(OAuthErrorBody))(body);
  const code = error._tag === "Some" ? error.value.error : undefined;
  if (code === "authorization_pending" || code === "slow_down") {
    const interval = code === "slow_down" ? Math.min(session.interval + 5, 30) : session.interval;
    return PollResult.Pending({ session: { ...session, interval, next_poll_at: nowSecs() + interval } });
  }
  return yield* fail(`xAI device authorization failed: ${body.trim()}`);
});

/** Exchanges the refresh token for a new access token. xAI rotates refresh tokens on use. */
export const refresh = Effect.fn("xai.refresh")(function* (tokens: OAuthTokens) {
  const discovery = yield* discover();
  const response = yield* send(
    SERVICE,
    HttpClientRequest.post(discovery.token_endpoint).pipe(
      HttpClientRequest.bodyUrlParams({
        grant_type: "refresh_token",
        client_id: CLIENT_ID,
        refresh_token: tokens.refresh_token,
      }),
    ),
  ).pipe(
    Effect.catchTag("HttpStatusError", (error) =>
      Effect.fail(
        error.status === 403
          ? new AppError({
              message: "xAI refused the refresh (HTTP 403): this subscription tier is not entitled to API access",
            })
          : error,
      ),
    ),
  );
  return yield* fromResponse(yield* decodeJson(SERVICE, TokenResponse, response), tokens);
});

const discover = Effect.fn("xai.discover")(function* () {
  const discovery = yield* json(SERVICE, Discovery, HttpClientRequest.get(`${ISSUER}/.well-known/openid-configuration`));
  yield* ensureXaiHttps(discovery.token_endpoint);
  return discovery;
});

/** Refuses endpoints outside xAI so a tampered discovery document cannot capture tokens. */
export const isXaiHttps = (endpoint: string): boolean => {
  if (!URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  return url.protocol === "https:" && (url.hostname === "x.ai" || url.hostname.endsWith(".x.ai"));
};

const ensureXaiHttps = (endpoint: string) =>
  isXaiHttps(endpoint) ? Effect.void : fail(`refusing non-xAI auth endpoint ${endpoint}`);
