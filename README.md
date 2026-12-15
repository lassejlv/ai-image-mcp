<img src="public/favicon.svg" width="96" alt="" />

# ai-image-mcp

An MCP server on Cloudflare Workers, written in TypeScript with [Hono](https://hono.dev) and [Effect](https://effect.website), that lets any MCP client generate and edit images through the subscription or API key you already have:

| Provider type | Connect with | Default model |
| --- | --- | --- |
| `xai` | SuperGrok or X Premium+ login from the dashboard, or `XAI_API_KEY` | `grok-imagine-image-2.0` |
| `codex` | ChatGPT plan with Codex, login from the dashboard, through the [Codex relay](#codex-relay) | `gpt-image-2` |
| `openai` | `OPENAI_API_KEY`, or any OpenAI-compatible service via `base_url` | `gpt-image-2.6-flare` |
| `gemini` | `GEMINI_API_KEY` | `gemini-nano-banana-2.1` |
| `fal` | `FAL_KEY`, with any model in fal's catalog | `google/nano-banana-2.1` |
| `quiver` | `QUIVERAI_API_KEY`; QuiverAI Arrow generates vector SVGs | `arrow-2` |

Every request can pick the provider, the model, and the generation settings. Images are saved to R2 and also returned inline to the client.

## Deploy

```sh
pnpm install
pnpm wrangler d1 create ai-image-mcp          # put the printed database_id in wrangler.jsonc
pnpm wrangler r2 bucket create ai-image-mcp-images
pnpm db:migrate

pnpm wrangler secret put AI_IMAGE_MCP_AUTH_USERNAME
pnpm wrangler secret put AI_IMAGE_MCP_AUTH_PASSWORD
openssl rand -hex 32 | pnpm wrangler secret put AI_IMAGE_MCP_AUTH_SECRET
pnpm wrangler secret put OPENAI_API_KEY       # and any other provider keys you use

pnpm deploy
```

Then add `https://<your worker>/mcp` as a remote MCP server in your client (Claude, ChatGPT connectors, Cursor, Claude Code with `claude mcp add --transport http ai-image https://<your worker>/mcp`), and connect subscriptions at `https://<your worker>/dashboard/`. `GET /health` answers `ok`.

For local development, `pnpm wrangler d1 migrations apply ai-image-mcp --local` and `pnpm dev` serve the Worker at `http://localhost:8787`. Without a sign-in configured the Worker answers only on loopback hosts, so a deployment is never left open; put local secrets in `.dev.vars`.

## Sign-in and OAuth

With `AI_IMAGE_MCP_AUTH_USERNAME` and `AI_IMAGE_MCP_AUTH_PASSWORD` set, the Worker runs its own OAuth 2.1 authorization server, the flow MCP clients expect. Clients discover it, register themselves, and send you to a sign-in page. The dashboard sits behind a sign-in with the same username and password, which sets an HttpOnly, SameSite=Strict session cookie that lasts 7 days.

| Variable | Meaning |
| --- | --- |
| `AI_IMAGE_MCP_AUTH_USERNAME`, `AI_IMAGE_MCP_AUTH_PASSWORD` | The sign-in. Set both to require OAuth on `/mcp` and a session on `/dashboard`. |
| `AI_IMAGE_MCP_AUTH_SECRET` | Key that signs client registrations, tokens, sessions, and image links. Required with a sign-in, because every Worker isolate must share it. Changing it signs everyone out. |
| `AI_IMAGE_MCP_PUBLIC_URL` | The URL clients use, when it differs from the request's own origin. |

Access tokens last an hour, and refresh tokens last 30 days. Client ids, codes, and tokens are HMAC-signed, so the only OAuth state stored is the list of redeemed authorization codes in D1, which keeps each code single-use until it expires. PKCE (S256) is required, redirects must go to https, loopback, or an app's own URL scheme, and each failed sign-in is delayed by a second.

## Dashboard

`/dashboard/` is a small web UI: connect xAI or ChatGPT with their device login, see which providers are ready, generate with any provider, model, and setting (including reference images), and browse what has been saved.

## Tools

**`generate_image`** creates or edits images. Only `prompt` is required.

| Argument | Meaning | Honoured by |
| --- | --- | --- |
| `prompt` | What to create, or the change to make | all |
| `provider`, `model` | Which configured provider and model to use | all |
| `input_images` | URLs or data URIs to edit or use as references; image URLs this server returned work too | all |
| `n` | Number of images (1-10) | all |
| `size` | `1024x1024`, `1536x1024`, `auto`, ... | openai, codex, fal |
| `aspect_ratio` | `1:1`, `16:9`, `9:16`, ... | xai, gemini, fal |
| `resolution` | `1k`, `2k`, `4k` | xai, gemini, fal |
| `quality` | `low`, `medium`, `high`, `auto` | xai (not `high`), openai, codex |
| `background` | `transparent`, `opaque`, `auto` | openai, codex |
| `output_format`, `output_compression` | `png` / `jpeg` / `webp`, 0-100 | openai (format also fal) |
| `seed`, `negative_prompt` | Diffusion controls | fal |
| `extra` | Any provider-specific field, merged into the request body, e.g. Quiver's `instructions` or `temperature` | all |
| `include_image_data` | Return image data inline (default from config) | all |

A setting the chosen provider does not support is reported back as not applied rather than silently dropped. Results name each saved image by a link, `https://<your worker>/images/<id>?token=<signed token>`, that serves the image bytes with no sign-in for 7 days, so agents can download results without `include_image_data`. The token is signed for that one image, so the link can't be altered to read another. Signed-in dashboard users still see every image at `/dashboard/images/<id>`.

**`list_providers`** reports each provider's connection state, its default model, the image models it offers right now, its supported settings, and how many input images it accepts. Model lists are fetched from each provider's own API: OpenAI `GET /models`, xAI `GET /image-generation-models`, Gemini `models.list`, Quiver `GET /v1/models`, and fal's model catalog. Each Worker isolate caches them for 10 minutes. The built-in list is used only when a provider isn't connected or its API fails, and for the Codex backend, which has no model listing.

## Configuration

Without configuration every built-in provider is offered and the first connected one is the default. To name providers, add OpenAI-compatible services, or set per-provider defaults, set `AI_IMAGE_MCP_CONFIG` under `vars` in `wrangler.jsonc`, as a JSON object or a JSON string. [`config.example.jsonc`](config.example.jsonc) shows every option. Unknown keys are rejected, so typos fail loudly. API keys are read from the secret named by `api_key_env`, or the provider's default name from the table above.

## Storage

Image bytes go to the `IMAGES` R2 bucket, and each image's prompt, provider, model, and settings to the `images` table in the `DB` D1 database. Subscription logins live in D1 too. Refresh tokens rotate on use, and several isolates may refresh at once, so a refreshed login is written only if the stored one is unchanged; a request that loses that race uses the login the winner saved.

## How the subscription logins work

- **xai** runs OAuth device-code login against `auth.x.ai` with xAI's public client for coding agents (the one Grok Build, Hermes, and OpenClaw use) and calls `api.x.ai/v1/images/*` with the resulting token. xAI has been seen to reject some SuperGrok tiers with HTTP 403; set `XAI_API_KEY` if that happens.
- **codex** runs the Codex CLI's device-code login against `auth.openai.com` and calls the same `chatgpt.com/backend-api/codex/images/*` endpoints the Codex CLI's image tool uses, so generations count against your ChatGPT plan instead of API credits.

Both are unofficial integrations of endpoints built for first-party tools and may change without notice.

### Codex relay

chatgpt.com answers every request from Cloudflare Workers with HTTP 403 and an HTML "blocked" page, before it even looks at the token, so the codex provider can't reach it from the Worker directly. [`relay/`](relay) is a dependency-free Node server that forwards the Worker's codex calls to `chatgpt.com/backend-api/codex` from a host outside Cloudflare. The ChatGPT login stays in the Worker; the relay stores nothing and only passes requests through that carry the shared secret in `X-Relay-Secret`.

| Variable | Where | Meaning |
| --- | --- | --- |
| `CODEX_RELAY_SECRET` | relay and Worker | Shared secret, at least 32 characters (`openssl rand -hex 32`). |
| `CODEX_RELAY_URL` | Worker | The relay's public https URL. When set, codex requests go there instead of chatgpt.com. |
| `PORT` | relay | Listening port, default `8080`. |
| `CODEX_RELAY_UPSTREAM` | relay | Where to forward, default `https://chatgpt.com/backend-api/codex`. |

Deploy it on Coolify:

1. New resource → Public repository → `https://github.com/lassejlv/ai-image-mcp`, branch `main`, build pack **Dockerfile**, base directory `/relay`.
2. Set the port to `8080`, add a domain with https (for example `https://codex-relay.example.com`), and add the environment variable `CODEX_RELAY_SECRET`.
3. Deploy, then check that `https://<relay>/health` answers `ok`.
4. Point the Worker at it: `pnpm wrangler secret put CODEX_RELAY_URL` and `pnpm wrangler secret put CODEX_RELAY_SECRET` with the same secret. Secrets apply at once, without a redeploy.

`relay/docker-compose.yml` runs the same image anywhere else with `CODEX_RELAY_SECRET=... docker compose up -d`. The dashboard starts the login, and the page's polling drives it: each poll asks the issuer at most as often as it allows. Disconnect removes the saved login.

## Development

```sh
pnpm typecheck
pnpm test        # runs in workerd with local D1 and R2, providers mocked
```

```
migrations/        D1 schema
public/            dashboard, sign-in stylesheet, and icon, served as Worker assets
src/
  index.ts         Hono routes: /mcp, /dashboard, OAuth, /health
  runtime.ts       Effect layers built from each request's bindings
  mcp.ts           MCP tools over the SDK's web-standard streamable HTTP transport
  oauth/           built-in OAuth 2.1 server: metadata, registration, sign-in, tokens
  dashboard.ts     the dashboard's API and image files
  app.ts           generation pipeline shared by MCP and the dashboard
  config.ts        AI_IMAGE_MCP_CONFIG schema and validation
  image.ts         provider-neutral request, settings, and result types
  media.ts         loading input images
  http.ts          errors and HTTP helpers on Effect's HttpClient
  storage.ts       D1 and R2 storage for images and logins
  auth/            API keys, OAuth grants, xAI and ChatGPT device logins
  providers/       one module per provider type, plus the registry
test/
  unit.test.ts     request bodies, config, tokens, signing
  worker.test.ts   the Worker end to end: MCP, OAuth, dashboard, logins, refreshes
```
