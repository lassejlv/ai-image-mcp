//! A built-in OAuth 2.1 authorization server, as the MCP authorization spec expects:
//! protected-resource and authorization-server metadata, dynamic client registration,
//! authorization code with PKCE, and refresh tokens. People sign in with one username
//! and password taken from Worker secrets, which also guard the dashboard.

import { Effect, Option, Schema } from "effect";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { cors } from "hono/cors";

import { type Env, readVar } from "../env.ts";
import type { HonoEnv } from "../hono.ts";
import { Storage } from "../storage.ts";
import { type Claims, makeSigner, pkceChallenge, randomToken, type Signer } from "./token.ts";

export const USERNAME_ENV = "AI_IMAGE_MCP_AUTH_USERNAME";
export const PASSWORD_ENV = "AI_IMAGE_MCP_AUTH_PASSWORD";
export const SECRET_ENV = "AI_IMAGE_MCP_AUTH_SECRET";

export const DASHBOARD_PATH = "/dashboard";
const SESSION_COOKIE = "aim_session";
const SESSION_TTL_SECS = 7 * 24 * 60 * 60;
const CODE_TTL_SECS = 120;
const ACCESS_TTL_SECS = 60 * 60;
const REFRESH_TTL_SECS = 30 * 24 * 60 * 60;
/** Slows password guessing; each failed sign-in waits this long before answering. */
const FAILED_LOGIN_DELAY = "1 second";

/** Issues and checks tokens for one public URL. */
export interface AuthServer {
  /** Public base URL without a trailing slash, e.g. `https://images.example.com`. */
  readonly issuer: string;
  readonly signer: Signer;
  readonly username: string;
  readonly password: string;
}

/**
 * Whether people must sign in. Without credentials the server answers only on loopback
 * hosts, for `wrangler dev`.
 */
export type AuthMode =
  | { readonly kind: "open" }
  | { readonly kind: "oauth"; readonly server: AuthServer }
  | { readonly kind: "misconfigured"; readonly message: string };

export const authMode = (env: Env, issuer: string): Effect.Effect<AuthMode> =>
  Effect.gen(function* () {
    const username = readVar(env, USERNAME_ENV);
    const password = readVar(env, PASSWORD_ENV);
    const secret = readVar(env, SECRET_ENV);
    if (username === undefined && password === undefined) return { kind: "open" };
    if (username === undefined || password === undefined) {
      return { kind: "misconfigured", message: `set both ${USERNAME_ENV} and ${PASSWORD_ENV} to enable OAuth, or neither` };
    }
    if (secret === undefined) {
      return {
        kind: "misconfigured",
        message: `set ${SECRET_ENV} to a long random value; it signs sign-ins and tokens across every Worker isolate`,
      };
    }
    return { kind: "oauth", server: { issuer, signer: yield* makeSigner(secret), username, password } };
  });

const now = () => Math.floor(Date.now() / 1000);

const isLoopback = (url: string) => ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);

/**
 * Refuses everything when the sign-in is misconfigured, and anything but loopback hosts
 * when there is no sign-in, so a deployed Worker is never left open.
 */
export const guard: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const auth = c.var.auth;
  if (auth.kind === "misconfigured") return c.text(auth.message, 503);
  if (auth.kind === "open" && !isLoopback(c.req.url)) {
    return c.text(`refusing to serve without authentication; set ${USERNAME_ENV}, ${PASSWORD_ENV} and ${SECRET_ENV}`, 503);
  }
  return next();
};

const checkCredentials = (server: AuthServer, username: string, password: string) =>
  Effect.gen(function* () {
    const usernameOk = yield* server.signer.sameSecret(username, server.username);
    const passwordOk = yield* server.signer.sameSecret(password, server.password);
    if (usernameOk && passwordOk) return true;
    yield* Effect.sleep(FAILED_LOGIN_DELAY);
    return false;
  });

const verify = (server: AuthServer, token: string | undefined) =>
  token === undefined ? Effect.succeed(Option.none<Claims>()) : server.signer.verify(token.trim());

/** Middleware for the MCP endpoint: requires a valid access token. */
export const requireBearer: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const auth = c.var.auth;
  if (auth.kind !== "oauth") return next();
  const header = c.req.header("authorization");
  const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
  const claims = await Effect.runPromise(verify(auth.server, token));
  if (Option.isSome(claims) && claims.value.typ === "access" && claims.value.exp > now()) return next();
  let challenge = `Bearer resource_metadata="${auth.server.issuer}/.well-known/oauth-protected-resource"`;
  if (token !== undefined) challenge += ', error="invalid_token"';
  return c.body(null, 401, { "WWW-Authenticate": challenge });
};

/** Middleware for the dashboard: requires a signed-in session. Pages redirect to the sign-in; API calls get 401. */
export const requireSession: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const auth = c.var.auth;
  if (auth.kind !== "oauth") return next();
  const claims = await Effect.runPromise(verify(auth.server, getCookie(c, SESSION_COOKIE)));
  if (Option.isSome(claims) && claims.value.typ === "session" && claims.value.exp > now()) return next();
  if (c.req.path.includes("/api/")) return c.body(null, 401);
  return c.redirect(`${DASHBOARD_PATH}/login`);
};

/** Middleware for `/images/:id`: requires an unexpired `token` signed for that image. */
export const requireImageLink: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const auth = c.var.auth;
  if (auth.kind !== "oauth") return next();
  const claims = await Effect.runPromise(verify(auth.server, c.req.query("token")));
  if (
    Option.isSome(claims) &&
    claims.value.typ === "image" &&
    String(claims.value.id) === c.req.param("id") &&
    claims.value.exp > now()
  ) {
    return next();
  }
  return c.text("invalid or expired image link", 403, { "Cache-Control": "no-store" });
};

const oauthServer = (c: Context<HonoEnv>): AuthServer | undefined =>
  c.var.auth.kind === "oauth" ? c.var.auth.server : undefined;

/** An OAuth error response body (RFC 6749 section 5.2). */
const oauthError = (c: Context<HonoEnv>, error: string, description: string, status: 400 | 401 = 400) =>
  c.json({ error, error_description: description }, status, { "Cache-Control": "no-store" });

/** Redirect targets must be https, a loopback http address, or an app's own scheme. */
export const isAllowedRedirect = (uri: string): boolean => {
  if (!URL.canParse(uri)) return false;
  const url = new URL(uri);
  const scheme = url.protocol.slice(0, -1);
  if (scheme === "https") return true;
  if (scheme === "http") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (["javascript", "data", "file", "about", "blob", "vbscript"].includes(scheme)) return false;
  return url.hash === "";
};

export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);

const page = (c: Context<HonoEnv>, status: 200 | 400 | 401, body: string) =>
  c.html(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · ai-image-mcp</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/oauth/login.css">
</head>
<body><main><img class="logo" src="/favicon.svg" alt="">${body}</main></body>
</html>`,
    status,
    { "Cache-Control": "no-store" },
  );

const errorNote = (error: string | undefined) =>
  error === undefined ? "" : `<p class="error" role="alert">${escapeHtml(error)}</p>`;

const credentialFields = `<label>Username<input name="username" autocomplete="username" autofocus required></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>`;

const sessionPage = (c: Context<HonoEnv>, error?: string) =>
  page(
    c,
    error === undefined ? 200 : 401,
    `<h1>Sign in to the dashboard</h1>
<p class="lede">Use the username and password this server was deployed with.</p>
<form method="post" action="${DASHBOARD_PATH}/login">
${credentialFields}
${errorNote(error)}
<button type="submit">Sign in</button>
</form>`,
  );

const AUTHORIZE_FIELDS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "code_challenge",
  "code_challenge_method",
  "state",
  "scope",
  "resource",
] as const;
type AuthorizeParams = Partial<Record<(typeof AUTHORIZE_FIELDS)[number], string>>;

const authorizeParams = (source: Record<string, unknown>): AuthorizeParams =>
  Object.fromEntries(
    AUTHORIZE_FIELDS.flatMap((key) => (typeof source[key] === "string" ? [[key, source[key]]] : [])),
  );

/** A validated authorization request. */
interface Authorization {
  readonly clientId: string;
  readonly clientName: string | null;
  readonly redirectUri: string;
  readonly codeChallenge: string;
}

/**
 * How an invalid authorization request is answered: on our own page when the redirect
 * target is unknown, otherwise by redirecting the error back to the client.
 */
type AuthorizeError =
  | { readonly kind: "page"; readonly message: string }
  | { readonly kind: "redirect"; readonly redirectUri: string; readonly error: string; readonly description: string };

const checkAuthorize = (server: AuthServer, params: AuthorizeParams) =>
  Effect.gen(function* () {
    const client = yield* server.signer.verify(params.client_id ?? "");
    if (Option.isNone(client) || client.value.typ !== "client") {
      return yield* Effect.fail<AuthorizeError>({
        kind: "page",
        message: "This app is not registered with this server. Reconnect it from your MCP client.",
      });
    }
    const registered = client.value.redirect_uris;
    const redirectUri =
      params.redirect_uri !== undefined
        ? registered.includes(params.redirect_uri)
          ? params.redirect_uri
          : undefined
        : registered.length === 1
          ? registered[0]
          : undefined;
    if (redirectUri === undefined) {
      return yield* Effect.fail<AuthorizeError>({
        kind: "page",
        message: "The redirect address does not match the one this app registered.",
      });
    }
    const fail = (error: string, description: string) =>
      Effect.fail<AuthorizeError>({ kind: "redirect", redirectUri, error, description });
    if (params.response_type !== "code") {
      return yield* fail("unsupported_response_type", "only response_type=code is supported");
    }
    if (!params.code_challenge || params.code_challenge_method !== "S256") {
      return yield* fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
    }
    return {
      clientId: params.client_id ?? "",
      clientName: client.value.name,
      redirectUri,
      codeChallenge: params.code_challenge,
    } satisfies Authorization;
  });

const redirectWith = (c: Context<HonoEnv>, uri: string, pairs: Record<string, string>, state: string | undefined) => {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(pairs)) url.searchParams.append(key, value);
  if (state !== undefined) url.searchParams.append("state", state);
  return c.redirect(url.toString(), 303);
};

const authorizeError = (c: Context<HonoEnv>, error: AuthorizeError, state: string | undefined) =>
  error.kind === "redirect"
    ? redirectWith(c, error.redirectUri, { error: error.error, error_description: error.description }, state)
    : page(c, 400, `<h1>Can't sign in</h1><p class="lede">${escapeHtml(error.message)}</p>`);

const loginPage = (c: Context<HonoEnv>, params: AuthorizeParams, request: Authorization, error?: string) => {
  const hidden = AUTHORIZE_FIELDS.map((name) => {
    const value = name === "redirect_uri" ? request.redirectUri : params[name];
    return value === undefined ? "" : `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
  }).join("");
  const target = URL.canParse(request.redirectUri)
    ? new URL(request.redirectUri).hostname || new URL(request.redirectUri).protocol
    : "";
  return page(
    c,
    error === undefined ? 200 : 401,
    `<h1>Sign in to ai-image-mcp</h1>
<p class="lede"><strong>${escapeHtml(request.clientName ?? "An MCP client")}</strong> wants to generate images with your providers. You'll return to <span class="mono">${escapeHtml(target)}</span>.</p>
<form method="post" action="/oauth/authorize">
${hidden}
${credentialFields}
${errorNote(error)}
<button type="submit">Sign in</button>
</form>`,
  );
};

const RegistrationRequest = Schema.Struct({
  redirect_uris: Schema.optionalKey(Schema.Array(Schema.String)),
  client_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const issueTokens = (c: Context<HonoEnv>, server: AuthServer, clientId: string) =>
  Effect.gen(function* () {
    const access = yield* server.signer.sign({ typ: "access", client_id: clientId, exp: now() + ACCESS_TTL_SECS });
    const refresh = yield* server.signer.sign({ typ: "refresh", client_id: clientId, exp: now() + REFRESH_TTL_SECS });
    return c.json(
      { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_SECS, refresh_token: refresh },
      200,
      { "Cache-Control": "no-store" },
    );
  });

const protectedResource = (c: Context<HonoEnv>) => {
  const server = oauthServer(c);
  if (server === undefined) return c.notFound();
  const { issuer } = server;
  return c.json({ resource: `${issuer}/mcp`, authorization_servers: [issuer], bearer_methods_supported: ["header"] });
};

const formField = (form: Record<string, unknown>, key: string): string | undefined => {
  const value = form[key];
  return typeof value === "string" ? value : undefined;
};

/** The OAuth endpoints and the dashboard's sign-in pages, which answer 404 without a sign-in configured. */
export const routes = new Hono<HonoEnv>()
  .use("/.well-known/*", cors())
  .use("/oauth/register", cors())
  .use("/oauth/token", cors())
  .get("/.well-known/oauth-protected-resource", (c) => protectedResource(c))
  .get("/.well-known/oauth-protected-resource/mcp", (c) => protectedResource(c))
  .get("/.well-known/oauth-authorization-server", (c) => {
    const server = oauthServer(c);
    if (server === undefined) return c.notFound();
    const { issuer } = server;
    return c.json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  })
  /** Dynamic client registration (RFC 7591). The client id is the signed registration, so nothing is stored. */
  .post("/oauth/register", async (c) => {
    const server = oauthServer(c);
    if (server === undefined) return c.notFound();
    const body = await c.req.json().catch(() => undefined);
    const request = Schema.decodeUnknownOption(RegistrationRequest)(body);
    if (Option.isNone(request)) return oauthError(c, "invalid_client_metadata", "the registration must be a JSON object");
    const redirectUris = request.value.redirect_uris ?? [];
    if (redirectUris.length === 0) return oauthError(c, "invalid_redirect_uri", "at least one redirect_uri is required");
    const bad = redirectUris.find((uri) => !isAllowedRedirect(uri));
    if (bad !== undefined) return oauthError(c, "invalid_redirect_uri", `redirect_uri ${bad} is not allowed`);
    const clientName = request.value.client_name ?? null;
    const clientId = await Effect.runPromise(
      server.signer.sign({ typ: "client", name: clientName, redirect_uris: redirectUris }),
    );
    return c.json(
      {
        client_id: clientId,
        client_id_issued_at: now(),
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
    );
  })
  .get("/oauth/authorize", async (c) => {
    const server = oauthServer(c);
    if (server === undefined) return c.notFound();
    const params = authorizeParams(c.req.query());
    const checked = await Effect.runPromise(Effect.result(checkAuthorize(server, params)));
    return checked._tag === "Success"
      ? loginPage(c, params, checked.success)
      : authorizeError(c, checked.failure, params.state);
  })
  .post("/oauth/authorize", async (c) => {
    const server = oauthServer(c);
    if (server === undefined) return c.notFound();
    const form = await c.req.parseBody();
    const params = authorizeParams(form);
    const checked = await Effect.runPromise(Effect.result(checkAuthorize(server, params)));
    if (checked._tag === "Failure") return authorizeError(c, checked.failure, params.state);
    const request = checked.success;
    const ok = await Effect.runPromise(
      checkCredentials(server, formField(form, "username") ?? "", formField(form, "password") ?? ""),
    );
    if (!ok) return loginPage(c, params, request, "Wrong username or password.");
    const code = await Effect.runPromise(
      server.signer.sign({
        typ: "code",
        jti: randomToken(16),
        client_id: request.clientId,
        redirect_uri: request.redirectUri,
        code_challenge: request.codeChallenge,
        exp: now() + CODE_TTL_SECS,
      }),
    );
    return redirectWith(c, request.redirectUri, { code }, params.state);
  })
  .post("/oauth/token", async (c) => {
    const server = oauthServer(c);
    if (server === undefined) return c.notFound();
    const form = await c.req.parseBody();
    const field = (key: string) => formField(form, key);
    const invalidGrant = (description: string) => oauthError(c, "invalid_grant", description);
    const grantType = field("grant_type");
    if (grantType === "authorization_code") {
      const code = await Effect.runPromise(verify(server, field("code")));
      if (Option.isNone(code) || code.value.typ !== "code") return invalidGrant("unknown authorization code");
      const claims = code.value;
      if (claims.exp <= now()) return invalidGrant("authorization code expired");
      if (field("client_id") !== undefined && field("client_id") !== claims.client_id) {
        return invalidGrant("authorization code was issued to another client");
      }
      if (field("redirect_uri") !== undefined && field("redirect_uri") !== claims.redirect_uri) {
        return invalidGrant("redirect_uri does not match the authorization request");
      }
      const verifier = field("code_verifier");
      if (verifier === undefined) return oauthError(c, "invalid_request", "code_verifier is required");
      if ((await Effect.runPromise(pkceChallenge(verifier))) !== claims.code_challenge) {
        return invalidGrant("code_verifier does not match the code_challenge");
      }
      const fresh = await c.var.run(
        Effect.gen(function* () {
          const storage = yield* Storage;
          return yield* storage.redeemCode(claims.jti, claims.exp);
        }).pipe(Effect.orDie),
      );
      if (!fresh) return invalidGrant("authorization code was already used");
      return Effect.runPromise(issueTokens(c, server, claims.client_id));
    }
    if (grantType === "refresh_token") {
      const refresh = await Effect.runPromise(verify(server, field("refresh_token")));
      if (Option.isNone(refresh) || refresh.value.typ !== "refresh") return invalidGrant("unknown refresh token");
      if (refresh.value.exp <= now()) return invalidGrant("refresh token expired; sign in again");
      if (field("client_id") !== undefined && field("client_id") !== refresh.value.client_id) {
        return invalidGrant("refresh token was issued to another client");
      }
      return Effect.runPromise(issueTokens(c, server, refresh.value.client_id));
    }
    return oauthError(c, "unsupported_grant_type", `grant_type ${grantType ?? ""} is not supported`);
  })
  .get(`${DASHBOARD_PATH}/login`, (c) => (oauthServer(c) === undefined ? c.notFound() : sessionPage(c)))
  .post(`${DASHBOARD_PATH}/login`, async (c) => {
    const server = oauthServer(c);
    if (server === undefined) return c.notFound();
    const form = await c.req.parseBody();
    const ok = await Effect.runPromise(
      checkCredentials(server, formField(form, "username") ?? "", formField(form, "password") ?? ""),
    );
    if (!ok) return sessionPage(c, "Wrong username or password.");
    const token = await Effect.runPromise(server.signer.sign({ typ: "session", exp: now() + SESSION_TTL_SECS }));
    const secure = server.issuer.startsWith("https://") ? "; Secure" : "";
    c.header(
      "Set-Cookie",
      `${SESSION_COOKIE}=${token}; Path=${DASHBOARD_PATH}; Max-Age=${SESSION_TTL_SECS}; HttpOnly; SameSite=Strict${secure}`,
    );
    return c.redirect(`${DASHBOARD_PATH}/`, 303);
  })
  .post(`${DASHBOARD_PATH}/logout`, (c) => {
    c.header("Set-Cookie", `${SESSION_COOKIE}=; Path=${DASHBOARD_PATH}; Max-Age=0; HttpOnly; SameSite=Strict`);
    return c.redirect(`${DASHBOARD_PATH}/login`, 303);
  });
