//! The Worker: MCP over streamable HTTP at `/mcp`, the dashboard at `/dashboard`, signed
//! image links at `/images`, the built-in OAuth server, and `/health`.

import { Effect, type Layer, ManagedRuntime } from "effect";
import type { HttpClient } from "effect/http";
import { Hono } from "hono";

import * as dashboard from "./dashboard.ts";
import type { HonoEnv } from "./hono.ts";
import { handleMcp } from "./mcp.ts";
import * as oauth from "./oauth/index.ts";
import { publicUrl, services } from "./runtime.ts";

/** Builds the Worker's routes. `http` replaces outgoing HTTP, for tests. */
export const makeApp = (http?: Layer.Layer<HttpClient.HttpClient>) =>
  new Hono<HonoEnv>()
    .onError((error, c) => c.json({ error: error.message }, 500))
    .use(async (c, next) => {
      const url = publicUrl(c.env, c.req.raw);
      const auth = await Effect.runPromise(oauth.authMode(c.env, url));
      const runtime = ManagedRuntime.make(services(c.env, url, auth, http));
      c.set("run", (effect) => runtime.runPromise(effect));
      c.set("publicUrl", url);
      c.set("auth", auth);
      try {
        await next();
      } finally {
        await runtime.dispose();
      }
    })
    .get("/health", (c) => c.text("ok"))
    .get("/favicon.svg", (c) => c.env.ASSETS.fetch(c.req.raw))
    .get("/oauth/login.css", (c) => c.env.ASSETS.fetch(c.req.raw))
    .route("/", oauth.routes)
    .use("/mcp", oauth.guard, oauth.requireBearer)
    .all("/mcp", (c) => c.var.run(handleMcp(c.req.raw)))
    .get("/images/:id", oauth.guard, oauth.requireImageLink, (c) => dashboard.serveImage(c, c.req.param("id")))
    .use(oauth.DASHBOARD_PATH, oauth.guard, oauth.requireSession)
    .use(`${oauth.DASHBOARD_PATH}/*`, oauth.guard, oauth.requireSession)
    .route("/", dashboard.routes);

export default makeApp();
