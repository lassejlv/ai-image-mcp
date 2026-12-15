//! Signed, self-contained OAuth artifacts: client ids, authorization codes, tokens,
//! dashboard sessions, and image links.
//!
//! Each is `base64url(json claims) . base64url(HMAC-SHA256)`, so the server keeps no
//! registry of clients or tokens.

import { Effect, Option, Result, Schema } from "effect";
import * as Base64Url from "effect/encoding/Base64Url";

/** Everything this server signs, distinguished by `typ` so one kind can never be replayed as another. */
export const Claims = Schema.Union([
  /** A dynamically registered client; the signed claims are its `client_id`. */
  Schema.Struct({
    typ: Schema.Literal("client"),
    name: Schema.NullOr(Schema.String),
    redirect_uris: Schema.Array(Schema.String),
  }),
  /** An authorization code, redeemable once before `exp`. */
  Schema.Struct({
    typ: Schema.Literal("code"),
    jti: Schema.String,
    client_id: Schema.String,
    redirect_uri: Schema.String,
    code_challenge: Schema.String,
    exp: Schema.Number,
  }),
  Schema.Struct({ typ: Schema.Literal("access"), client_id: Schema.String, exp: Schema.Number }),
  Schema.Struct({ typ: Schema.Literal("refresh"), client_id: Schema.String, exp: Schema.Number }),
  /** A signed-in dashboard browser session, carried in a cookie. */
  Schema.Struct({ typ: Schema.Literal("session"), exp: Schema.Number }),
  /** A link to one saved image, readable without a sign-in until `exp`. */
  Schema.Struct({ typ: Schema.Literal("image"), id: Schema.Number, exp: Schema.Number }),
]);
export type Claims = typeof Claims.Type;

const decodeClaims = Schema.decodeUnknownOption(Schema.fromJsonString(Claims));
const encoder = new TextEncoder();

/** Signs and verifies {@link Claims} with one HMAC key. */
export interface Signer {
  readonly sign: (claims: Claims) => Effect.Effect<string>;
  /** The claims of a token this signer produced, or none for anything else. */
  readonly verify: (token: string) => Effect.Effect<Option.Option<Claims>>;
  /** Compares `given` with `expected` in constant time. */
  readonly sameSecret: (given: string, expected: string) => Effect.Effect<boolean>;
}

export const makeSigner = (secret: string): Effect.Effect<Signer> =>
  Effect.gen(function* () {
    const key = yield* Effect.promise(() =>
      crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
        "sign",
        "verify",
      ]),
    );
    const mac = (text: string) =>
      Effect.promise(() => crypto.subtle.sign("HMAC", key, encoder.encode(text))).pipe(
        Effect.map((bytes) => new Uint8Array(bytes)),
      );

    const sign = (claims: Claims) =>
      Effect.gen(function* () {
        const payload = Base64Url.encode(JSON.stringify(claims));
        return `${payload}.${Base64Url.encode(yield* mac(payload))}`;
      });

    const verify = (token: string) =>
      Effect.gen(function* () {
        const [payload, signature, ...rest] = token.split(".");
        if (payload === undefined || signature === undefined || rest.length > 0) return Option.none<Claims>();
        const sig = Base64Url.decode(signature);
        if (Result.isFailure(sig)) return Option.none<Claims>();
        const valid = yield* Effect.promise(() =>
          crypto.subtle.verify("HMAC", key, sig.success, encoder.encode(payload)),
        );
        if (!valid) return Option.none<Claims>();
        const json = Base64Url.decodeString(payload);
        return Result.isSuccess(json) ? decodeClaims(json.success) : Option.none<Claims>();
      });

    const sameSecret = (given: string, expected: string) =>
      Effect.gen(function* () {
        const a = yield* mac(given);
        const b = yield* mac(expected);
        return crypto.subtle.timingSafeEqual(a, b);
      });

    return { sign, verify, sameSecret };
  });

/** The S256 PKCE challenge for `verifier`. */
export const pkceChallenge = (verifier: string): Effect.Effect<string> =>
  Effect.promise(() => crypto.subtle.digest("SHA-256", encoder.encode(verifier))).pipe(
    Effect.map((digest) => Base64Url.encode(new Uint8Array(digest))),
  );

export const randomToken = (bytes: number): string => Base64Url.encode(crypto.getRandomValues(new Uint8Array(bytes)));
