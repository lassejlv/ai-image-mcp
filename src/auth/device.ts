//! The device-code login shared by the xAI and ChatGPT flows, split into a start step and
//! a poll step so a Worker can drive it from successive browser requests.

import { Data, Schema } from "effect";

import type { OAuthTokens } from "./tokens.ts";

/** The verification step a person completes in a browser during device-code login. */
export const DevicePrompt = Schema.Struct({
  verification_uri: Schema.String,
  user_code: Schema.String,
});
export interface DevicePrompt extends Schema.Schema.Type<typeof DevicePrompt> {}

/** A started device-code login, saved between polls. */
export const DeviceSession = Schema.Struct({
  prompt: DevicePrompt,
  /** xAI's `device_code`, or ChatGPT's `device_auth_id`. */
  device_code: Schema.String,
  /** Seconds between polls. */
  interval: Schema.Number,
  /** Unix seconds after which the code is no longer valid. */
  expires_at: Schema.Number,
  /** Unix seconds before which the issuer must not be polled again. */
  next_poll_at: Schema.Number,
});
export interface DeviceSession extends Schema.Schema.Type<typeof DeviceSession> {}

/** What one poll of the token endpoint found. */
export type PollResult = Data.TaggedEnum<{
  Pending: { readonly session: DeviceSession };
  Approved: { readonly tokens: OAuthTokens };
}>;
export const PollResult = Data.taggedEnum<PollResult>();

/** Where a dashboard login stands, kept between the browser's polls. */
export const LoginState = Schema.Union([
  Schema.Struct({ state: Schema.Literal("pending"), session: DeviceSession }),
  Schema.Struct({ state: Schema.Literal("connected") }),
  Schema.Struct({ state: Schema.Literal("failed"), error: Schema.String }),
]);
export type LoginState = typeof LoginState.Type;
