// Forwards the Worker's Codex calls to the ChatGPT backend from a non-Cloudflare IP.
// chatgpt.com answers requests from Cloudflare Workers with a 403 "blocked" page, so the
// Worker sends codex requests here instead, authenticated with a shared secret.

import { createServer } from "node:http";
import { Readable } from "node:stream";
import { timingSafeEqual } from "node:crypto";

const SECRET = process.env.CODEX_RELAY_SECRET ?? "";
const PORT = Number(process.env.PORT ?? 8080);
const UPSTREAM = (process.env.CODEX_RELAY_UPSTREAM ?? "https://chatgpt.com/backend-api/codex").replace(/\/+$/, "");

if (SECRET.length < 32) {
  console.error("CODEX_RELAY_SECRET must be set to at least 32 characters (openssl rand -hex 32)");
  process.exit(1);
}

const secret = Buffer.from(SECRET);
const DROPPED = new Set([
  "host", "connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer",
  "proxy-authorization", "proxy-connection", "content-length", "x-relay-secret",
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port", "x-real-ip", "forwarded",
]);

const authorized = (value) => {
  const given = Buffer.from(typeof value === "string" ? value : "");
  return given.length === secret.length && timingSafeEqual(given, secret);
};

const reply = (res, status, message) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message } }));
};

createServer(async (req, res) => {
  const path = new URL(req.url ?? "/", "http://relay").pathname;
  if (path === "/health") return void res.end("ok");
  if (!authorized(req.headers["x-relay-secret"])) return reply(res, 401, "missing or wrong X-Relay-Secret");
  if (path.split("/").includes("..")) return reply(res, 400, "invalid path");

  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || DROPPED.has(name) || name.startsWith("cf-")) continue;
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  const started = Date.now();
  try {
    const upstream = await fetch(UPSTREAM + path, {
      method: req.method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: "half",
      signal: AbortSignal.timeout(600_000),
    });
    const out = {};
    upstream.headers.forEach((value, name) => {
      if (!DROPPED.has(name) && name !== "content-encoding") out[name] = value;
    });
    res.writeHead(upstream.status, out);
    if (upstream.body) for await (const chunk of upstream.body) res.write(chunk);
    res.end();
    console.log(`${req.method} ${path} -> ${upstream.status} in ${Date.now() - started}ms`);
  } catch (error) {
    console.error(`${req.method} ${path} failed: ${error}`);
    if (!res.headersSent) reply(res, 502, `relay could not reach the Codex backend: ${error}`);
    else res.destroy();
  }
}).listen(PORT, "0.0.0.0", () => console.log(`codex relay on :${PORT} -> ${UPSTREAM}`));
