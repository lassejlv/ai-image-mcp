import { Effect, Exit, Option } from "effect";
import { describe, expect, it } from "vitest";

import { accountId, expiresSoon, fromResponse, nowSecs } from "../src/auth/tokens.ts";
import { isXaiHttps } from "../src/auth/xai.ts";
import { parseConfig, providerConfigs } from "../src/config.ts";
import { errorMessage } from "../src/http.ts";
import { type ImageRequest, present, sniffMime, withDefaults } from "../src/image.ts";
import { escapeHtml, isAllowedRedirect } from "../src/oauth/index.ts";
import { makeSigner, pkceChallenge } from "../src/oauth/token.ts";
import { mergeJson } from "../src/providers/client.ts";
import * as codex from "../src/providers/codex.ts";
import * as fal from "../src/providers/fal.ts";
import * as gemini from "../src/providers/gemini.ts";
import * as openai from "../src/providers/openai.ts";
import * as quiver from "../src/providers/quiver.ts";
import * as xai from "../src/providers/xai.ts";
import { short } from "../src/storage.ts";
import { jwt } from "./mock-http.ts";

const run = Effect.runPromise;
const bytes = (text: string) => new TextEncoder().encode(text);

const request = (overrides: Partial<ImageRequest>): ImageRequest => ({
  prompt: "a fox",
  model: "m",
  settings: {},
  inputImages: [],
  ...overrides,
});

describe("image settings", () => {
  it("request values win over defaults, extra keys merge", () => {
    const merged = withDefaults(
      { size: "1536x1024", extra: { style: "b" } },
      { quality: "high", size: "1024x1024", extra: { moderation: "low", style: "a" } },
    );
    expect(merged).toEqual({ size: "1536x1024", quality: "high", extra: { moderation: "low", style: "b" } });
  });

  it("lists only set settings", () => {
    expect(present({ n: 2, seed: 7 })).toEqual(["n", "seed"]);
  });

  it("sniffs common formats", () => {
    expect(sniffMime(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d))).toBe("image/png");
    expect(sniffMime(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0))).toBe("image/jpeg");
    expect(sniffMime(bytes("RIFF\0\0\0\0WEBPVP8"))).toBe("image/webp");
    expect(sniffMime(bytes('<?xml version="1.0"?>\n<svg xmlns="x"/>'))).toBe("image/svg+xml");
    expect(sniffMime(bytes('  <svg viewBox="0 0 1 1"></svg>'))).toBe("image/svg+xml");
    expect(sniffMime(bytes("<html><svg/></html>"))).toBeUndefined();
    expect(sniffMime(bytes("hello"))).toBeUndefined();
  });
});

describe("http", () => {
  it("extracts nested error messages", () => {
    expect(errorMessage('{"error":{"message":"bad size"}}')).toBe("bad size");
    expect(errorMessage('{"error":"invalid_grant"}')).toBe("invalid_grant");
    expect(errorMessage('{"detail":"Unauthorized"}')).toBe("Unauthorized");
    expect(errorMessage("plain text")).toBe("plain text");
    expect(errorMessage("")).toBe("no error details");
  });
});

describe("oauth tokens", () => {
  const tokens = (access: string) => ({ access_token: access, refresh_token: "refresh" });

  it("takes expiry from the JWT", () => {
    expect(expiresSoon(tokens(jwt({ exp: nowSecs() + 30 })))).toBe(true);
    expect(expiresSoon(tokens(jwt({ exp: nowSecs() + 3600 })))).toBe(false);
    expect(expiresSoon(tokens("opaque"))).toBe(false);
  });

  it("reads the ChatGPT account id claim", () => {
    const access = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_1" } });
    expect(accountId(tokens(access))).toBe("acct_1");
  });

  it("keeps the previous refresh token when it was not rotated", async () => {
    const next = await run(fromResponse({ access_token: "new", expires_in: 60 }, tokens("old")));
    expect(next.refresh_token).toBe("refresh");
    expect(expiresSoon(next)).toBe(true);
  });

  it("trusts only xAI https endpoints", () => {
    expect(isXaiHttps("https://auth.x.ai/oauth2/token")).toBe(true);
    expect(isXaiHttps("http://auth.x.ai/oauth2/token")).toBe(false);
    expect(isXaiHttps("https://evil.example/x.ai")).toBe(false);
    expect(isXaiHttps("https://notx.ai/token")).toBe(false);
  });
});

describe("config", () => {
  it("offers every built-in provider without a config", async () => {
    const config = await run(parseConfig(undefined));
    expect(providerConfigs(config).map(([name]) => name)).toEqual(["xai", "codex", "openai", "gemini", "fal", "quiver"]);
  });

  it("parses named providers in order, from an object or JSON text", async () => {
    const value = {
      default_provider: "flux",
      output: { inline_images: false },
      providers: {
        flux: { type: "fal", model: "fal-ai/flux/dev", defaults: { seed: 42 } },
        together: { type: "openai", base_url: "https://api.together.xyz/v1", api_key_env: "TOGETHER_API_KEY" },
        grok: { type: "xai", auth: "oauth", defaults: { quality: "medium", aspect_ratio: "16:9" } },
      },
    };
    for (const raw of [value, JSON.stringify(value)]) {
      const config = await run(parseConfig(raw));
      expect(providerConfigs(config).map(([name]) => name)).toEqual(["flux", "together", "grok"]);
      expect(config.output?.inline_images).toBe(false);
      expect(config.providers?.grok?.defaults?.quality).toBe("medium");
      expect(config.providers?.flux?.defaults?.seed).toBe(42);
    }
  });

  it("rejects typos, unsupported auth, API keys on codex, and unknown defaults", async () => {
    const fails = async (raw: unknown) => Exit.isFailure(await Effect.runPromiseExit(parseConfig(raw)));
    expect(await fails({ providers: { a: { type: "xai", modle: "x" } } })).toBe(true);
    expect(await fails({ providers: { a: { type: "gemini", auth: "oauth" } } })).toBe(true);
    expect(await fails({ providers: { a: { type: "codex", api_key_env: "X" } } })).toBe(true);
    expect(await fails({ default_provider: "nope", providers: { a: { type: "fal" } } })).toBe(true);
    expect(await fails("{not json")).toBe(true);
  });
});

describe("provider request bodies", () => {
  it("merges extra into nested objects", () => {
    expect(mergeJson({ a: 1, cfg: { x: 1, y: 2 } }, { a: 2, cfg: { y: 3 }, b: true })).toEqual({
      a: 2,
      cfg: { x: 1, y: 3 },
      b: true,
    });
  });

  it("openai maps supported settings and extra", () => {
    const body = openai.requestBody(
      request({
        model: "gpt-image-2",
        settings: {
          n: 2,
          size: "1536x1024",
          quality: "high",
          background: "transparent",
          output_format: "webp",
          output_compression: 80,
          aspect_ratio: "16:9",
          extra: { moderation: "low" },
        },
      }),
    );
    expect(body).toEqual({
      model: "gpt-image-2",
      prompt: "a fox",
      n: 2,
      size: "1536x1024",
      quality: "high",
      background: "transparent",
      output_format: "webp",
      output_compression: 80,
      moderation: "low",
    });
  });

  it("codex inlines edit images as data URLs", () => {
    const body = codex.requestBody(
      request({
        prompt: "add a red hat",
        model: "gpt-image-2",
        settings: { size: "1024x1536", quality: "high" },
        inputImages: [{ data: bytes("foo"), mimeType: "image/png" }],
      }),
    );
    expect(body).toEqual({
      model: "gpt-image-2",
      prompt: "add a red hat",
      size: "1024x1536",
      quality: "high",
      images: [{ image_url: "data:image/png;base64,Zm9v" }],
    });
  });

  it("xai uses aspect ratio and base64 output, sends one image or an array, and rejects high quality", async () => {
    const body = await run(
      xai.requestBody(
        request({
          prompt: "a lighthouse",
          model: "grok-imagine-image-2.0",
          settings: { aspect_ratio: "16:9", resolution: "2K", quality: "medium" },
        }),
      ),
    );
    expect(body).toEqual({
      model: "grok-imagine-image-2.0",
      prompt: "a lighthouse",
      response_format: "b64_json",
      aspect_ratio: "16:9",
      resolution: "2k",
      quality: "medium",
    });
    const png = { data: bytes("png"), mimeType: "image/png" };
    const one = await run(xai.requestBody(request({ inputImages: [png] })));
    expect(one.image).toEqual({ type: "image_url", url: "data:image/png;base64,cG5n" });
    const two = await run(xai.requestBody(request({ inputImages: [png, png] })));
    expect(two.images).toHaveLength(2);
    const high = await Effect.runPromiseExit(xai.requestBody(request({ settings: { quality: "high" } })));
    expect(Exit.isFailure(high)).toBe(true);
  });

  it("gemini uses its own casing and merges extra into generationConfig", () => {
    const body = gemini.requestBody(
      request({
        settings: {
          aspect_ratio: "16:9",
          resolution: "2k",
          extra: { generationConfig: { thinkingConfig: { thinkingLevel: "high" } } },
        },
      }),
    );
    expect(body.generationConfig).toEqual({
      responseModalities: ["IMAGE"],
      imageConfig: { aspectRatio: "16:9", imageSize: "2K" },
      thinkingConfig: { thinkingLevel: "high" },
    });
  });

  it("gemini explains a response without images", async () => {
    const exit = await Effect.runPromiseExit(
      gemini.extractImages({
        candidates: [{ content: { parts: [{ text: "I can't draw that." }] }, finishReason: "IMAGE_SAFETY" }],
      }),
    );
    expect(Exit.isFailure(exit) && String(exit.cause)).toMatch(/I can't draw that\..*IMAGE_SAFETY/);
  });

  it("fal maps sizes and diffusion settings", () => {
    const body = fal.requestBody(
      request({
        prompt: "a koi pond",
        settings: { n: 2, size: "1280x720", seed: 7, negative_prompt: "text", extra: { num_inference_steps: 28 } },
      }),
    );
    expect(body).toEqual({
      prompt: "a koi pond",
      num_images: 2,
      image_size: { width: 1280, height: 720 },
      seed: 7,
      negative_prompt: "text",
      num_inference_steps: 28,
    });
    expect(fal.imageSize("landscape_16_9")).toBe("landscape_16_9");
  });

  it("quiver sends references as base64 and extra verbatim", () => {
    const body = quiver.requestBody(
      request({
        prompt: "a fox logo",
        model: "arrow-2",
        settings: { n: 2, extra: { instructions: "flat, two colours", temperature: 0.4 } },
        inputImages: [{ data: bytes("foo"), mimeType: "image/png" }],
      }),
    );
    expect(body).toEqual({
      model: "arrow-2",
      prompt: "a fox logo",
      n: 2,
      references: [{ base64: "Zm9v" }],
      instructions: "flat, two colours",
      temperature: 0.4,
    });
  });
});

describe("oauth server", () => {
  it("round-trips signed claims and rejects tampering", async () => {
    const signer = await run(makeSigner("key"));
    const claims = { typ: "access", client_id: "c", exp: 10 } as const;
    const token = await run(signer.sign(claims));
    expect(await run(signer.verify(token))).toEqual(Option.some(claims));

    const other = await run(makeSigner("other"));
    expect(Option.isNone(await run(other.verify(token)))).toBe(true);
    const [payload, signature] = token.split(".");
    const forged = btoa(JSON.stringify({ typ: "access", client_id: "c", exp: 99999999999 })).replace(/=+$/, "");
    expect(Option.isNone(await run(signer.verify(`${forged}.${signature}`)))).toBe(true);
    expect(Option.isNone(await run(signer.verify(payload ?? "")))).toBe(true);
  });

  it("compares secrets", async () => {
    const signer = await run(makeSigner("key"));
    expect(await run(signer.sameSecret("hunter2", "hunter2"))).toBe(true);
    expect(await run(signer.sameSecret("hunter3", "hunter2"))).toBe(false);
    expect(await run(signer.sameSecret("", "hunter2"))).toBe(false);
  });

  it("computes the S256 challenge", async () => {
    expect(await run(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"))).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });

  it("allows only safe redirects", () => {
    expect(isAllowedRedirect("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirect("http://localhost:6274/oauth/callback")).toBe(true);
    expect(isAllowedRedirect("http://127.0.0.1:33418/callback")).toBe(true);
    expect(isAllowedRedirect("cursor://anysphere.cursor-retrieval/oauth/callback")).toBe(true);
    expect(isAllowedRedirect("http://evil.example/callback")).toBe(false);
    expect(isAllowedRedirect("javascript:alert(1)")).toBe(false);
    expect(isAllowedRedirect("not a url")).toBe(false);
  });

  it("escapes html", () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
  });
});

describe("storage", () => {
  it("names gallery images from the first words of the prompt", () => {
    expect(short("A Red Fox, in the SNOW at dawn!")).toBe("a-red-fox-in-the-snow");
  });
});
