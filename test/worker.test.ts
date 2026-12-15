import { env } from "cloudflare:test";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";

import type { Env } from "../src/env.ts";
import { makeApp } from "../src/index.ts";
import { type Claims, makeSigner } from "../src/oauth/token.ts";
import { type Call, jwt, mockHttp, PNG, PNG_B64 } from "./mock-http.ts";

const LOCAL = "http://localhost";
const PUBLIC = "https://images.example.com";

const signToken = (secret: string, claims: Claims) =>
  Effect.runPromise(Effect.flatMap(makeSigner(secret), (signer) => signer.sign(claims)));

const testEnv = (vars: Record<string, unknown> = {}): Env => ({ ...env, ...vars });

const json = (body: unknown, status = 200) => Response.json(body, { status });

const mcpRequest = (id: number, method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});

interface McpResult {
  readonly content: ReadonlyArray<{ type: string; text?: string; data?: string; mimeType?: string }>;
  readonly structuredContent?: Record<string, any>;
  readonly isError?: boolean;
}

const setup = (handler: (call: Call) => Response | Promise<Response>, vars: Record<string, unknown> = {}) => {
  const http = mockHttp(handler);
  const app = makeApp(http.layer);
  const workerEnv = testEnv(vars);
  const request = (url: string, init: RequestInit = {}) => app.request(url, init, workerEnv);
  const mcp = async (method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) => {
    const response = await request(`${LOCAL}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(mcpRequest(1, method, params)),
    });
    return { response, body: (await response.json()) as { result: any; error?: unknown } };
  };
  const tool = async (name: string, args: Record<string, unknown> = {}) =>
    (await mcp("tools/call", { name, arguments: args })).body.result as McpResult;
  return { http, app, request, mcp, tool, env: workerEnv };
};

beforeEach(async () => {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM oauth_grants"),
    env.DB.prepare("DELETE FROM device_logins"),
    env.DB.prepare("DELETE FROM images"),
    env.DB.prepare("DELETE FROM used_codes"),
  ]);
});

const OPENAI = {
  AI_IMAGE_MCP_CONFIG: { providers: { openai: { type: "openai", defaults: { quality: "high" } } } },
  OPENAI_API_KEY: "sk-test",
};

const openaiHandler = (call: Call) => {
  if (call.url.pathname === "/v1/models") {
    return json({ data: [{ id: "gpt-image-old", created: 1 }, { id: "gpt-image-new", created: 2 }, { id: "gpt-5" }] });
  }
  if (call.url.pathname.startsWith("/v1/images/")) {
    return json({ data: [{ b64_json: PNG_B64, revised_prompt: "a fox, revised" }] });
  }
  return json({ error: "unexpected" }, 404);
};

describe("worker", () => {
  it("answers health checks and refuses public hosts without a sign-in", async () => {
    const { request } = setup(openaiHandler);
    expect(await (await request(`${LOCAL}/health`)).text()).toBe("ok");
    const refused = await request(`${PUBLIC}/mcp`, { method: "POST" });
    expect(refused.status).toBe(503);
    expect(await refused.text()).toContain("AI_IMAGE_MCP_AUTH_USERNAME");
    expect((await request(`${PUBLIC}/dashboard/`)).status).toBe(503);
  });

  it("refuses to run with a sign-in but no signing secret", async () => {
    const { request } = setup(openaiHandler, {
      AI_IMAGE_MCP_AUTH_USERNAME: "lasse",
      AI_IMAGE_MCP_AUTH_PASSWORD: "pw",
    });
    const response = await request(`${PUBLIC}/mcp`, { method: "POST" });
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("AI_IMAGE_MCP_AUTH_SECRET");
  });

  it("lists tools and providers over MCP", async () => {
    const { mcp, tool } = setup(openaiHandler, OPENAI);
    const init = await mcp("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.body.result.serverInfo.name).toBe("ai-image-mcp");
    expect(init.body.result.instructions).toContain("generate_image");

    const tools = await mcp("tools/list");
    expect(tools.body.result.tools.map((t: { name: string }) => t.name)).toEqual(["generate_image", "list_providers"]);
    const schema = tools.body.result.tools[0].inputSchema;
    expect(schema.required).toEqual(["prompt"]);
    expect(schema.properties.quality.enum).toEqual(["low", "medium", "high", "auto"]);

    const listed = await tool("list_providers");
    const [openai] = listed.structuredContent?.providers;
    expect(openai).toMatchObject({
      name: "openai",
      type: "openai",
      ready: true,
      auth: "API key from OPENAI_API_KEY",
      auth_method: "api_key",
      default: true,
      models: ["gpt-image-new", "gpt-image-old"],
      models_live: true,
      defaults: { quality: "high" },
    });
  });

  it("generates, saves, serves, and edits images", async () => {
    const { http, tool, request } = setup(openaiHandler, OPENAI);
    const result = await tool("generate_image", { prompt: "a fox", aspect_ratio: "16:9", n: 1 });
    expect(result.isError).toBeFalsy();
    const outcome = result.structuredContent!;
    expect(outcome).toMatchObject({
      provider: "openai",
      model: "gpt-image-2.6-flare",
      ignored_settings: ["aspect_ratio"],
      images: [{ mime_type: "image/png", bytes: PNG.byteLength, revised_prompt: "a fox, revised" }],
    });
    const url: string = outcome.images[0].url;
    expect(url).toMatch(/^http:\/\/localhost\/images\/\d+$/);
    expect(result.content[0]?.text).toContain(url);
    expect(result.content[0]?.text).toContain("Not supported by openai, so not applied: aspect_ratio");
    expect(result.content[1]).toEqual({ type: "image", data: PNG_B64, mimeType: "image/png" });

    const sent = http.calls.find((call) => call.url.pathname === "/v1/images/generations");
    expect(sent?.request.headers.get("authorization")).toBe("Bearer sk-test");
    expect(await sent?.request.json()).toEqual({ model: "gpt-image-2.6-flare", prompt: "a fox", n: 1, quality: "high" });

    const image = await request(url);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-security-policy")).toContain("sandbox");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(PNG);

    const edit = await tool("generate_image", { prompt: "add a hat", input_images: [url] });
    expect(edit.isError).toBeFalsy();
    const editCall = http.calls.find((call) => call.url.pathname === "/v1/images/edits");
    const form = await editCall!.request.formData();
    expect(form.get("prompt")).toBe("add a hat");
    const file = form.get("image[]") as unknown as File;
    expect(file.type).toBe("image/png");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG);
  });

  it("reports bad arguments and provider failures as tool errors", async () => {
    const { tool } = setup(
      (call) => (call.url.pathname === "/v1/images/generations" ? json({ error: { message: "bad size" } }, 400) : openaiHandler(call)),
      OPENAI,
    );
    const typo = await tool("generate_image", { prompt: "a fox", sise: "1x1" });
    expect(typo.isError).toBe(true);
    expect(typo.content[0]?.text).toContain("invalid arguments");

    const failed = await tool("generate_image", { prompt: "a fox" });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]?.text).toBe(
      "openai (gpt-image-2.6-flare) failed: openai returned HTTP 400: bad size",
    );

    const unknown = await tool("generate_image", { prompt: "a fox", provider: "nope" });
    expect(unknown.content[0]?.text).toBe('unknown provider "nope"; configured providers: openai');

    const local = await tool("generate_image", { prompt: "a fox", input_images: ["/tmp/fox.png"] });
    expect(local.content[0]?.text).toContain("cannot read local files");
  });
});

describe("oauth", () => {
  const AUTH = {
    ...OPENAI,
    AI_IMAGE_MCP_AUTH_USERNAME: "lasse",
    AI_IMAGE_MCP_AUTH_PASSWORD: "a long passphrase",
    AI_IMAGE_MCP_AUTH_SECRET: "0123456789abcdef0123456789abcdef",
  };
  const REDIRECT = "http://localhost:6274/oauth/callback";
  const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

  const form = (fields: Record<string, string>) => ({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });

  it("signs an MCP client in with PKCE and refresh tokens", async () => {
    const { request } = setup(openaiHandler, AUTH);
    const mcpPost = (token?: string) =>
      request(`${PUBLIC}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(mcpRequest(1, "tools/list")),
      });

    const anonymous = await mcpPost();
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource"`,
    );

    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      expect(await (await request(`${PUBLIC}${path}`)).json()).toEqual({
        resource: `${PUBLIC}/mcp`,
        authorization_servers: [PUBLIC],
        bearer_methods_supported: ["header"],
      });
    }
    const metadata: any = await (await request(`${PUBLIC}/.well-known/oauth-authorization-server`)).json();
    expect(metadata.token_endpoint).toBe(`${PUBLIC}/oauth/token`);

    const rejected = await request(`${PUBLIC}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }),
    });
    expect(rejected.status).toBe(400);

    const registered = await request(`${PUBLIC}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Test <client>" }),
    });
    expect(registered.status).toBe(201);
    const { client_id: clientId } = (await registered.json()) as { client_id: string };

    const params = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: CHALLENGE,
      code_challenge_method: "S256",
      state: "xyz",
    };
    const page = await request(`${PUBLIC}/oauth/authorize?${new URLSearchParams(params)}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Test &lt;client&gt;");

    const noPkce = await request(
      `${PUBLIC}/oauth/authorize?${new URLSearchParams({ ...params, code_challenge_method: "plain" })}`,
    );
    expect(noPkce.status).toBe(303);
    expect(new URL(noPkce.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");

    const wrong = await request(`${PUBLIC}/oauth/authorize`, form({ ...params, username: "lasse", password: "nope" }));
    expect(wrong.status).toBe(401);

    const approved = await request(
      `${PUBLIC}/oauth/authorize`,
      form({ ...params, username: "lasse", password: "a long passphrase" }),
    );
    expect(approved.status).toBe(303);
    const callback = new URL(approved.headers.get("location")!);
    expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT);
    expect(callback.searchParams.get("state")).toBe("xyz");
    const code = callback.searchParams.get("code")!;

    const exchange = (fields: Record<string, string>) => request(`${PUBLIC}/oauth/token`, form(fields));
    const badVerifier = await exchange({ grant_type: "authorization_code", code, code_verifier: "wrong", client_id: clientId });
    expect(await badVerifier.json()).toMatchObject({ error: "invalid_grant" });

    const tokens = (await (
      await exchange({ grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: REDIRECT })
    ).json()) as { access_token: string; refresh_token: string; expires_in: number };
    expect(tokens.expires_in).toBe(3600);

    const reused = await exchange({ grant_type: "authorization_code", code, code_verifier: VERIFIER });
    expect(await reused.json()).toMatchObject({ error: "invalid_grant", error_description: "authorization code was already used" });

    const authorized = await mcpPost(tokens.access_token);
    expect(authorized.status).toBe(200);
    expect(((await authorized.json()) as any).result.tools).toHaveLength(2);

    expect((await mcpPost(tokens.refresh_token)).status).toBe(401);

    const refreshed = (await (
      await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId })
    ).json()) as { access_token: string };
    expect((await mcpPost(refreshed.access_token)).status).toBe(200);
  });

  it("puts the dashboard behind a session sign-in", async () => {
    const { request } = setup(openaiHandler, AUTH);
    const page = await request(`${PUBLIC}/dashboard/`);
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("/dashboard/login");
    expect((await request(`${PUBLIC}/dashboard/api/providers`)).status).toBe(401);

    const signIn = await request(`${PUBLIC}/dashboard/login`, form({ username: "lasse", password: "a long passphrase" }));
    expect(signIn.status).toBe(303);
    const cookie = signIn.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly; SameSite=Strict; Secure");
    const session = { headers: { cookie: cookie.split(";")[0]! } };

    const providers: any = await (await request(`${PUBLIC}/dashboard/api/providers`, session)).json();
    expect(providers.sign_out).toBe(true);
    expect(providers.providers[0].name).toBe("openai");

    const html = await request(`${PUBLIC}/dashboard/`, session);
    expect(html.status).toBe(200);
    expect(await html.text()).toContain('<script src="app.js"');
  });

  it("returns signed image links that serve the bytes without a sign-in", async () => {
    const { request, http } = setup(openaiHandler, AUTH);
    const now = Math.floor(Date.now() / 1000);
    const sign = (claims: Claims) => signToken(AUTH.AI_IMAGE_MCP_AUTH_SECRET, claims);
    const access = await sign({ typ: "access", client_id: "test", exp: now + 60 });
    const call = async (args: Record<string, unknown>) => {
      const response = await request(`${PUBLIC}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${access}`,
        },
        body: JSON.stringify(mcpRequest(1, "tools/call", { name: "generate_image", arguments: args })),
      });
      return ((await response.json()) as { result: McpResult }).result;
    };

    const result = await call({ prompt: "a fox", include_image_data: false });
    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(1);
    const { id, url } = result.structuredContent!.images[0] as { id: number; url: string };
    expect(url).toMatch(new RegExp(`^${PUBLIC}/images/${id}\\?token=[\\w-]+\\.[\\w-]+$`));

    const image = await request(url);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toBe("image/png");
    expect(image.headers.get("content-security-policy")).toContain("sandbox");
    expect(new Uint8Array(await image.arrayBuffer())).toEqual(PNG);

    const token = new URL(url).searchParams.get("token")!;
    const [payload, signature] = token.split(".") as [string, string];
    const flipped = `${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
    const rejected = [
      `${PUBLIC}/images/${id}`,
      `${PUBLIC}/images/${id}?token=${payload}.${flipped}`,
      `${PUBLIC}/images/${id + 1}?token=${token}`,
      `${PUBLIC}/images/${id}?token=${await sign({ typ: "image", id, exp: now - 1 })}`,
      `${PUBLIC}/images/${id}?token=${await sign({ typ: "session", exp: now + 60 })}`,
      `${PUBLIC}/images/${id}?token=${await signToken("another secret", { typ: "image", id, exp: now + 60 })}`,
    ];
    for (const link of rejected) {
      const response = await request(link);
      expect(response.status, link).toBe(403);
      expect(await response.text()).toBe("invalid or expired image link");
    }

    const dashboard = await request(`${PUBLIC}/dashboard/images/${id}`);
    expect(dashboard.status).toBe(302);
    expect(dashboard.headers.get("location")).toBe("/dashboard/login");

    const edit = await call({ prompt: "add a hat", input_images: [url], include_image_data: false });
    expect(edit.isError).toBeFalsy();
    const editCall = http.calls.find((c) => c.url.pathname === "/v1/images/edits");
    const file = (await editCall!.request.formData()).get("image[]") as unknown as File;
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(PNG);
  });
});

describe("subscription logins", () => {
  const XAI = { AI_IMAGE_MCP_CONFIG: { providers: { grok: { type: "xai", auth: "oauth" } } } };

  it("connects xAI through the dashboard's device login", async () => {
    let polls = 0;
    const { request, http } = setup((call) => {
      switch (call.url.pathname) {
        case "/.well-known/openid-configuration":
          return json({
            token_endpoint: "https://auth.x.ai/oauth2/token",
            device_authorization_endpoint: "https://auth.x.ai/oauth2/device/code",
          });
        case "/oauth2/device/code":
          return json({
            device_code: "dev",
            user_code: "ABCD-EFGH",
            verification_uri: "https://accounts.x.ai/device",
            interval: 1,
          });
        case "/oauth2/token":
          polls += 1;
          return polls === 1
            ? json({ error: "authorization_pending" }, 400)
            : json({ access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }), refresh_token: "r1" });
        default:
          return json({ models: [{ id: "grok-imagine-image-2.0", created: 1 }] });
      }
    }, XAI);
    const api = async (method = "GET"): Promise<any> => (await request(`${LOCAL}/dashboard/api/login/xai`, { method })).json();

    expect(await api()).toEqual({ state: "idle" });
    const prompt = await api("POST");
    expect(prompt).toEqual({ verification_uri: "https://accounts.x.ai/device", user_code: "ABCD-EFGH" });
    expect(await api("POST")).toEqual(prompt);
    expect(await api()).toEqual({ state: "pending", prompt });
    expect(polls).toBe(0);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await api()).toEqual({ state: "pending", prompt });
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(await api()).toEqual({ state: "connected" });
    expect(polls).toBe(2);
    const tokenCall = http.calls.filter((c) => c.url.pathname === "/oauth2/token")[1]!;
    expect((await tokenCall.request.formData()).get("device_code")).toBe("dev");

    const providers: any = await (await request(`${LOCAL}/dashboard/api/providers`)).json();
    expect(providers.providers[0]).toMatchObject({
      name: "grok",
      ready: true,
      auth: "xAI (SuperGrok / X Premium+) login",
      auth_method: "login",
      login: "xai",
    });

    expect(await api("DELETE")).toEqual({ removed: true });
    expect(await api()).toEqual({ state: "idle" });
  });

  const saveGrant = (tokens: Record<string, string>) =>
    env.DB.prepare("INSERT INTO oauth_grants (issuer, tokens, version, updated_at) VALUES ('xai', ?, 1, 0)")
      .bind(JSON.stringify(tokens))
      .run();

  const xaiImages = (call: Call) => {
    if (call.url.pathname === "/.well-known/openid-configuration") {
      return json({ token_endpoint: "https://auth.x.ai/oauth2/token" });
    }
    return json({ data: [{ b64_json: PNG_B64 }] });
  };

  it("refreshes an expiring login and saves the rotated tokens", async () => {
    const fresh = jwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
    await saveGrant({ access_token: jwt({ exp: 1 }), refresh_token: "old" });
    const { tool, http } = setup((call) => {
      if (call.url.pathname === "/oauth2/token") return json({ access_token: fresh, refresh_token: "new" });
      return xaiImages(call);
    }, XAI);

    const result = await tool("generate_image", { prompt: "a lighthouse" });
    expect(result.isError).toBeFalsy();
    const refresh = http.calls.find((c) => c.url.pathname === "/oauth2/token")!;
    expect((await refresh.request.formData()).get("refresh_token")).toBe("old");
    const generation = http.calls.find((c) => c.url.pathname === "/v1/images/generations")!;
    expect(generation.request.headers.get("authorization")).toBe(`Bearer ${fresh}`);

    const row = await env.DB.prepare("SELECT tokens, version FROM oauth_grants WHERE issuer = 'xai'").first<{
      tokens: string;
      version: number;
    }>();
    expect(row?.version).toBe(2);
    expect(JSON.parse(row!.tokens)).toMatchObject({ access_token: fresh, refresh_token: "new" });
  });

  it("uses the tokens another request saved when it loses a refresh race", async () => {
    const theirs = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, who: "theirs" });
    await saveGrant({ access_token: jwt({ exp: 1 }), refresh_token: "old" });
    const { tool, http } = setup(async (call) => {
      if (call.url.pathname === "/oauth2/token") {
        await env.DB.prepare("UPDATE oauth_grants SET tokens = ?, version = version + 1")
          .bind(JSON.stringify({ access_token: theirs, refresh_token: "theirs" }))
          .run();
        return json({ error: "invalid_grant" }, 400);
      }
      return xaiImages(call);
    }, XAI);

    const result = await tool("generate_image", { prompt: "a lighthouse" });
    expect(result.isError).toBeFalsy();
    const generation = http.calls.find((c) => c.url.pathname === "/v1/images/generations")!;
    expect(generation.request.headers.get("authorization")).toBe(`Bearer ${theirs}`);
  });

  it("retries once with a forced refresh after a 401", async () => {
    const stale = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, n: 1 });
    const fresh = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, n: 2 });
    await saveGrant({ access_token: stale, refresh_token: "r" });
    const { tool } = setup((call) => {
      if (call.url.pathname === "/oauth2/token") return json({ access_token: fresh, refresh_token: "r2" });
      if (call.url.pathname === "/v1/images/generations") {
        return call.request.headers.get("authorization") === `Bearer ${fresh}`
          ? json({ data: [{ b64_json: PNG_B64 }] })
          : json({ error: { message: "expired" } }, 401);
      }
      return xaiImages(call);
    }, XAI);
    const result = await tool("generate_image", { prompt: "a lighthouse" });
    expect(result.isError).toBeFalsy();
  });
});

describe("codex relay", () => {
  const CODEX = { AI_IMAGE_MCP_CONFIG: { providers: { codex: { type: "codex" } } } };
  const access = jwt({ exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "acct_1" } });
  const saveChatgpt = () =>
    env.DB.prepare("INSERT INTO oauth_grants (issuer, tokens, version, updated_at) VALUES ('chatgpt', ?, 1, 0)")
      .bind(JSON.stringify({ access_token: access, refresh_token: "r" }))
      .run();

  it("sends codex requests through the relay with the shared secret", async () => {
    await saveChatgpt();
    const { tool, http } = setup(() => json({ data: [{ b64_json: PNG_B64 }] }), {
      ...CODEX,
      CODEX_RELAY_URL: "https://relay.example.com/",
      CODEX_RELAY_SECRET: "s3cret",
    });
    const result = await tool("generate_image", { prompt: "a fox" });
    expect(result.isError).toBeFalsy();
    const call = http.calls[0]!;
    expect(call.url.href).toBe("https://relay.example.com/images/generations");
    expect(call.request.headers.get("x-relay-secret")).toBe("s3cret");
    expect(call.request.headers.get("authorization")).toBe(`Bearer ${access}`);
    expect(call.request.headers.get("chatgpt-account-id")).toBe("acct_1");
    expect(call.request.headers.get("originator")).toBe("codex_cli_rs");
  });

  it("requires the secret with a relay URL", async () => {
    await saveChatgpt();
    const { tool, http } = setup(() => json({ data: [{ b64_json: PNG_B64 }] }), {
      ...CODEX,
      CODEX_RELAY_URL: "https://relay.example.com",
    });
    const result = await tool("generate_image", { prompt: "a fox" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("CODEX_RELAY_SECRET");
    expect(http.calls).toHaveLength(0);
  });

  it("explains chatgpt.com's block page without a relay", async () => {
    await saveChatgpt();
    const { tool, http } = setup(
      () => new Response("<html><body>blocked</body></html>", { status: 403, headers: { "content-type": "text/html" } }),
      CODEX,
    );
    const result = await tool("generate_image", { prompt: "a fox" });
    expect(http.calls[0]?.url.href).toBe("https://chatgpt.com/backend-api/codex/images/generations");
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("CODEX_RELAY_URL");
  });
});
