//! The web dashboard at `/dashboard`: provider status, browser logins, a generate form,
//! and a gallery of saved images. Its pages are static assets; this module serves them
//! behind the sign-in and answers the page's API calls.

import { Effect, Option, Schema } from "effect";
import { type Context, Hono } from "hono";

import { GenerateImageArgs, generate } from "./app.ts";
import { type Issuer, loginStatus, logout, startLogin } from "./auth/index.ts";
import type { HonoEnv } from "./hono.ts";
import type { Services } from "./runtime.ts";
import { DASHBOARD_PATH } from "./oauth/index.ts";
import { Registry } from "./providers/index.ts";
import { Storage } from "./storage.ts";

/** Most recent images listed in the gallery. */
const GALLERY_LIMIT = 120;

/** Relative to the dashboard page, so it resolves wherever the page is served. */
const imageUrl = (id: number) => `images/${id}`;

const ACCOUNTS: Record<string, Issuer> = { xai: "xai", codex: "chatgpt" };

/** An error returned to the browser as `{"error": "..."}`. */
const apiError = (c: Context<HonoEnv>, status: 400 | 404 | 500 | 502, message: string): Response =>
  c.json({ error: message }, status);

/** Runs an effect for an API call, answering its failure as a JSON error. */
const api = async <A extends object>(
  c: Context<HonoEnv>,
  effect: Effect.Effect<A, { readonly message: string }, Services>,
  status: 500 | 502 = 500,
): Promise<Response> => {
  const result = await c.var.run(Effect.result(effect));
  return result._tag === "Success" ? c.json(result.success) : apiError(c, status, result.failure.message);
};

const asset = (c: Context<HonoEnv>, path: string) =>
  c.env.ASSETS.fetch(new Request(new URL(path, c.req.url), { headers: c.req.raw.headers }));

export const routes = new Hono<HonoEnv>()
  .get(DASHBOARD_PATH, (c) => c.redirect(`${DASHBOARD_PATH}/`, 301))
  .get(`${DASHBOARD_PATH}/`, (c) => asset(c, `${DASHBOARD_PATH}/`))
  .get(`${DASHBOARD_PATH}/app.css`, (c) => asset(c, `${DASHBOARD_PATH}/app.css`))
  .get(`${DASHBOARD_PATH}/app.js`, (c) => asset(c, `${DASHBOARD_PATH}/app.js`))
  .get(`${DASHBOARD_PATH}/favicon.svg`, (c) => asset(c, "/favicon.svg"))
  .get(`${DASHBOARD_PATH}/api/providers`, (c) =>
    api(
      c,
      Effect.gen(function* () {
        const registry = yield* Registry;
        return {
          providers: yield* registry.infos,
          storage: "Cloudflare R2 (metadata in D1)",
          sign_out: c.var.auth.kind === "oauth",
        };
      }),
    ),
  )
  .post(`${DASHBOARD_PATH}/api/generate`, async (c) => {
    const body = await c.req.json().catch(() => undefined);
    const args = Schema.decodeUnknownOption(GenerateImageArgs)(body);
    if (Option.isNone(args)) return apiError(c, 400, "the request must be a JSON object with a prompt");
    return api(
      c,
      generate({ ...args.value, include_image_data: false }, false).pipe(
        Effect.map(({ outcome }) => ({ ...outcome, urls: outcome.images.map((image) => imageUrl(image.id)) })),
      ),
    );
  })
  .get(`${DASHBOARD_PATH}/api/images`, (c) =>
    api(
      c,
      Effect.gen(function* () {
        const storage = yield* Storage;
        const images = yield* storage.listImages(GALLERY_LIMIT);
        return images.map((image) => ({
          name: image.name,
          url: imageUrl(image.id),
          bytes: image.bytes,
          created: image.created,
        }));
      }),
    ),
  )
  .get(`${DASHBOARD_PATH}/api/login/:account`, (c) => {
    const issuer = ACCOUNTS[c.req.param("account")];
    if (issuer === undefined) return unknownAccount(c);
    return api(c, loginStatus(issuer));
  })
  /** Starts a device-code login and returns the code to show; a login waiting for approval returns its code. */
  .post(`${DASHBOARD_PATH}/api/login/:account`, (c) => {
    const issuer = ACCOUNTS[c.req.param("account")];
    if (issuer === undefined) return unknownAccount(c);
    return api(c, startLogin(issuer), 502);
  })
  .delete(`${DASHBOARD_PATH}/api/login/:account`, (c) => {
    const issuer = ACCOUNTS[c.req.param("account")];
    if (issuer === undefined) return unknownAccount(c);
    return api(c, logout(issuer).pipe(Effect.map((removed) => ({ removed }))));
  })
  .get(`${DASHBOARD_PATH}/images/:id`, (c) => serveImage(c, c.req.param("id")));

/** Answers with a saved image's bytes, for the dashboard and for signed image links. */
export const serveImage = async (c: Context<HonoEnv>, id: string): Promise<Response> => {
  const file = await c.var.run(
    Effect.gen(function* () {
      const storage = yield* Storage;
      return yield* storage.readImage(id);
    }).pipe(Effect.orElseSucceed(() => Option.none())),
  );
  if (Option.isNone(file)) return apiError(c, 404, "not found");
  // Generated SVGs can carry scripts; the sandbox keeps them from running on this origin.
  return c.body(file.value.body, 200, {
    "Content-Type": file.value.mimeType,
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, max-age=31536000, immutable",
  });
};

const unknownAccount = (c: Context<HonoEnv>) =>
  apiError(c, 400, `unknown account "${c.req.param("account") ?? ""}"; use xai or codex`);
