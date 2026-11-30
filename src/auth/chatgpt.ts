//! ChatGPT OAuth: the device-code flow the Codex CLI uses, which lets a ChatGPT plan
//! generate images through the Codex backend instead of paid API credits.

import { Effect, Schema } from "effect";
import { HttpClientRequest } from "effect/http";

import { decodeJson, json, jsonBody, send, withContext } from "../http.ts";
import { type DeviceSession, PollResult } from "./device.ts";
import { fromResponse, nowSecs, type OAuthTokens, TokenResponse } from "./tokens.ts";

const AUTH_ORIGIN = "https://auth.openai.com";
/** The Codex CLI's public OAuth client. */
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const SERVICE = "ChatGPT auth";
/** How long OpenAI keeps a device code valid, in seconds. */
const DEVICE_CODE_LIFETIME = 15 * 60;

/** OpenAI has sent the user code as `user_code` and `usercode`, and the interval as a number or a string. */
const UserCode = Schema.Struct({
  device_auth_id: Schema.String,
  user_code: Schema.optionalKey(Schema.String),
  usercode: Schema.optionalKey(Schema.String),
  interval: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
});

const DeviceGrant = Schema.Struct({
  authorization_code: Schema.String,
  code_verifier: Schema.String,
});

/** Starts OpenAI's device-code flow. */
export const start = Effect.fn("chatgpt.start")(function* () {
  const code = yield* json(
    SERVICE,
    UserCode,
    HttpClientRequest.post(`${AUTH_ORIGIN}/api/accounts/deviceauth/usercode`).pipe(jsonBody({ client_id: CLIENT_ID })),
  );
  const userCode = code.user_code ?? code.usercode ?? "";
  const interval = Math.max(Number(code.interval ?? 5) || 5, 1);
  return {
    prompt: { verification_uri: `${AUTH_ORIGIN}/codex/device`, user_code: userCode },
    device_code: code.device_auth_id,
    interval,
    expires_at: nowSecs() + DEVICE_CODE_LIFETIME,
    next_poll_at: nowSecs() + interval,
  } satisfies DeviceSession;
});

/** Asks once whether the person approved the login, and exchanges the grant for tokens when they did. */
export const poll = Effect.fn("chatgpt.poll")(function* (session: DeviceSession) {
  const pending = yield* send(
    SERVICE,
    HttpClientRequest.post(`${AUTH_ORIGIN}/api/accounts/deviceauth/token`).pipe(
      jsonBody({ device_auth_id: session.device_code, user_code: session.prompt.user_code }),
    ),
  ).pipe(
    Effect.map((response) => ({ response })),
    Effect.catchTag("HttpStatusError", (error) =>
      error.status === 403 || error.status === 404 ? Effect.succeed({ response: undefined }) : Effect.fail(error),
    ),
  );
  if (pending.response === undefined) {
    return PollResult.Pending({ session: { ...session, next_poll_at: nowSecs() + session.interval } });
  }
  const grant = yield* decodeJson(SERVICE, DeviceGrant, pending.response);
  const tokens = yield* json(
    SERVICE,
    TokenResponse,
    HttpClientRequest.post(`${AUTH_ORIGIN}/oauth/token`).pipe(
      HttpClientRequest.bodyUrlParams({
        grant_type: "authorization_code",
        client_id: CLIENT_ID,
        code: grant.authorization_code,
        code_verifier: grant.code_verifier,
        redirect_uri: `${AUTH_ORIGIN}/deviceauth/callback`,
      }),
    ),
  ).pipe(withContext("exchanging the ChatGPT authorization code"));
  return PollResult.Approved({ tokens: yield* fromResponse(tokens) });
});

/** Exchanges the refresh token for a new access token. */
export const refresh = Effect.fn("chatgpt.refresh")(function* (tokens: OAuthTokens) {
  const body = yield* json(
    SERVICE,
    TokenResponse,
    HttpClientRequest.post(`${AUTH_ORIGIN}/oauth/token`).pipe(
      jsonBody({
        client_id: CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        scope: "openid profile email",
      }),
    ),
  );
  return yield* fromResponse(body, tokens);
});
