//! Credentials: API keys from Worker secrets and OAuth logins to subscriptions.

import { Effect, Option } from "effect";
import type { HttpClient } from "effect/http";

import { Bindings, readVar } from "../env.ts";
import { AppError, type Failure, withContext } from "../http.ts";
import { Storage } from "../storage.ts";
import * as chatgpt from "./chatgpt.ts";
import { type DeviceSession, LoginState, PollResult } from "./device.ts";
import { expiresSoon, nowSecs, type OAuthTokens, accountId } from "./tokens.ts";
import * as xai from "./xai.ts";

/** An account system this server can log in to with the device-code flow. */
export type Issuer = "xai" | "chatgpt";

interface IssuerFlow {
  readonly displayName: string;
  readonly start: () => Effect.Effect<DeviceSession, Failure, HttpClient.HttpClient>;
  readonly poll: (session: DeviceSession) => Effect.Effect<PollResult, Failure, HttpClient.HttpClient>;
  readonly refresh: (tokens: OAuthTokens) => Effect.Effect<OAuthTokens, Failure, HttpClient.HttpClient>;
}

export const ISSUERS: Record<Issuer, IssuerFlow> = {
  xai: { displayName: "xAI (SuperGrok / X Premium+)", ...xai },
  chatgpt: { displayName: "ChatGPT (Codex)", ...chatgpt },
};

/** One way a provider can authenticate. */
export type Credential =
  | { readonly kind: "api_key"; readonly env: string; readonly literal?: string | undefined }
  | { readonly kind: "oauth"; readonly issuer: Issuer };

/** Which kind of credential a provider is using. */
export type AuthMethod = "api_key" | "login";

/** The credentials a provider accepts, tried in order; the first available one is used. */
export interface Auth {
  readonly credentials: ReadonlyArray<Credential>;
  readonly setupHint: string;
}

/** Whether a provider can authenticate right now, and how. */
export interface AuthStatus {
  readonly method: AuthMethod | undefined;
  readonly detail: string;
}

/** The token a request is sent with. */
export interface Bearer {
  readonly token: string;
  /** ChatGPT workspace the token belongs to, sent by the Codex backend. */
  readonly accountId?: string | undefined;
  /** Whether a forced refresh can produce a new token after a 401. */
  readonly refreshable: boolean;
}

const apiKey = Effect.fn("Auth.apiKey")(function* (credential: Credential & { kind: "api_key" }) {
  const env = yield* Bindings;
  const literal = credential.literal?.trim() ? credential.literal : undefined;
  return literal ?? readVar(env, credential.env);
});

const isAvailable = Effect.fn("Auth.isAvailable")(function* (credential: Credential) {
  if (credential.kind === "api_key") return (yield* apiKey(credential)) !== undefined;
  const storage = yield* Storage;
  return yield* storage.grantExists(credential.issuer);
});

const describe = (credential: Credential): string => {
  if (credential.kind === "oauth") return `${ISSUERS[credential.issuer].displayName} login`;
  return credential.literal ? "API key from config" : `API key from ${credential.env}`;
};

const active = Effect.fn("Auth.active")(function* (auth: Auth) {
  for (const credential of auth.credentials) {
    if (yield* isAvailable(credential)) return Option.some(credential);
  }
  return Option.none<Credential>();
});

export const status = (auth: Auth): Effect.Effect<AuthStatus, never, Bindings | Storage> =>
  active(auth).pipe(
    Effect.map(
      Option.match({
        onNone: () => ({ method: undefined, detail: `not connected: ${auth.setupHint}` }),
        onSome: (credential) => ({
          method: credential.kind === "api_key" ? ("api_key" as const) : ("login" as const),
          detail: describe(credential),
        }),
      }),
    ),
    Effect.catch((error) => Effect.succeed({ method: undefined, detail: `credential check failed: ${error.message}` })),
  );

/** Resolves the bearer token to send, refreshing an OAuth grant when it is about to expire. */
export const bearer = Effect.fn("Auth.bearer")(function* (auth: Auth, forceRefresh: boolean) {
  const credential = yield* active(auth);
  if (Option.isNone(credential)) {
    return yield* new AppError({ message: `not connected: ${auth.setupHint}` });
  }
  const chosen = credential.value;
  if (chosen.kind === "api_key") {
    const key = yield* apiKey(chosen);
    if (key === undefined) return yield* new AppError({ message: "API key disappeared" });
    return { token: key, refreshable: false } satisfies Bearer;
  }
  const tokens = yield* grantTokens(chosen.issuer, forceRefresh);
  return { token: tokens.access_token, accountId: accountId(tokens), refreshable: true } satisfies Bearer;
});

/**
 * The saved grant for `issuer`, refreshed when it expires soon or `force` is set.
 *
 * Refresh tokens rotate on use and several Worker isolates may refresh at once, so the
 * new grant is written only if the stored one is unchanged. A request that loses the race
 * uses the grant the winner saved.
 */
const grantTokens = Effect.fn("Auth.grantTokens")(function* (issuer: Issuer, force: boolean) {
  const storage = yield* Storage;
  const flow = ISSUERS[issuer];
  const loaded = yield* storage.loadGrant(issuer);
  if (Option.isNone(loaded)) return yield* new AppError({ message: `no saved ${flow.displayName} login` });
  const { tokens, version } = loaded.value;
  if (!force && !expiresSoon(tokens)) return tokens;

  const savedByAnother = storage.loadGrant(issuer).pipe(
    Effect.map(Option.filter((grant) => grant.version !== version)),
    Effect.map(Option.map((grant) => grant.tokens)),
  );
  const refreshed = yield* flow.refresh(tokens).pipe(
    withContext(`refreshing the ${flow.displayName} login failed; log in again`),
    Effect.map(Option.some),
    Effect.catch((error) =>
      savedByAnother.pipe(
        Effect.flatMap((saved) => (Option.isSome(saved) ? Effect.succeed(Option.none<OAuthTokens>()) : Effect.fail(error))),
      ),
    ),
  );
  if (Option.isSome(refreshed) && (yield* storage.replaceGrant(issuer, refreshed.value, version))) {
    return refreshed.value;
  }
  const saved = yield* savedByAnother;
  if (Option.isSome(saved)) return saved.value;
  return yield* new AppError({ message: `the ${flow.displayName} login changed while refreshing; try again` });
});

/** A dashboard login as the browser sees it. */
export type LoginView =
  | { readonly state: "idle" }
  | { readonly state: "pending"; readonly prompt: DeviceSession["prompt"] }
  | { readonly state: "connected" }
  | { readonly state: "failed"; readonly error: string };

const view = (state: Option.Option<LoginState>): LoginView => {
  if (Option.isNone(state)) return { state: "idle" };
  const value = state.value;
  return value.state === "pending" ? { state: "pending", prompt: value.session.prompt } : value;
};

/** Starts a device-code login, or returns the one already waiting for approval. */
export const startLogin = Effect.fn("Auth.startLogin")(function* (issuer: Issuer) {
  const storage = yield* Storage;
  const current = yield* storage.loginState(issuer);
  if (Option.isSome(current) && current.value.state === "pending" && current.value.session.expires_at > nowSecs()) {
    return current.value.session.prompt;
  }
  const session = yield* ISSUERS[issuer].start();
  yield* storage.setLoginState(issuer, { state: "pending", session });
  return session.prompt;
});

/**
 * Where a dashboard login stands. A pending login asks the issuer once whether it was
 * approved, at most as often as the issuer allows, and saves the grant when it was.
 */
export const loginStatus = Effect.fn("Auth.loginStatus")(function* (issuer: Issuer) {
  const storage = yield* Storage;
  const current = yield* storage.loginState(issuer);
  if (Option.isNone(current) || current.value.state !== "pending") return view(current);
  const { session } = current.value;
  const flow = ISSUERS[issuer];
  const now = nowSecs();
  if (now >= session.expires_at) {
    const failed: LoginState = { state: "failed", error: `timed out waiting for the ${flow.displayName} login to be approved` };
    yield* storage.setLoginState(issuer, failed);
    return view(Option.some(failed));
  }
  if (now < session.next_poll_at) return view(current);

  const next = yield* flow.poll(session).pipe(
    Effect.flatMap(
      PollResult.$match({
        Pending: ({ session }) => Effect.succeed<LoginState>({ state: "pending", session }),
        Approved: ({ tokens }) => storage.saveGrant(issuer, tokens).pipe(Effect.as<LoginState>({ state: "connected" })),
      }),
    ),
    Effect.catch((error) => Effect.succeed<LoginState>({ state: "failed", error: error.message })),
  );
  yield* storage.setLoginState(issuer, next);
  return view(Option.some(next));
});

/** Removes a saved login. False when there was none. */
export const logout = Effect.fn("Auth.logout")(function* (issuer: Issuer) {
  const storage = yield* Storage;
  const removed = yield* storage.deleteGrant(issuer);
  yield* storage.clearLoginState(issuer);
  return removed;
});
