//! The MCP server: `generate_image` and `list_providers` over streamable HTTP, stateless,
//! so any Worker isolate can answer any request.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { type CallToolResult, CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import { Effect, Schema } from "effect";

import { GenerateImageArgs, generate, summary } from "./app.ts";
import { AppConfig } from "./config.ts";
import { PublicUrl } from "./env.ts";
import { toBase64 } from "./image.ts";
import { IMAGE_LINK_TTL_SECS } from "./media.ts";
import { Registry } from "./providers/index.ts";
import type { Services } from "./runtime.ts";

const VERSION = "0.1.0";

/** Input images arrive as data URIs, so allow far more than the transport's 4 MiB default. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;

const INSTRUCTIONS =
  "Generate and edit images with generate_image. " +
  "Call list_providers first to see which providers are connected, their models, and which settings each one supports. " +
  "Pass input_images (URLs, including image URLs this server returned, or data URIs) to edit images or use them as references. " +
  `Results are saved and their URLs returned; each URL serves the image itself, without a sign-in, for ${IMAGE_LINK_TTL_SECS / 86400} days.`;

const GENERATE_DESCRIPTION =
  "Generate or edit images with a configured provider (xAI Grok Imagine, ChatGPT/Codex GPT Image, OpenAI, Gemini, fal, QuiverAI for SVG, or an OpenAI-compatible service). " +
  "Saves the images and returns their URLs, plus the image data unless disabled. " +
  "Settings a provider does not support are reported back, not silently applied.";

const LIST_DESCRIPTION =
  "List the configured image providers: whether each is connected, its default model, the image models it offers right now (fetched from the provider's API), the settings it supports, and how many input images it accepts for edits.";

const generateInputSchema = {
  ...Schema.toJsonSchemaDocument(GenerateImageArgs).schema,
  type: "object" as const,
  additionalProperties: false,
};

const decodeArgs = Schema.decodeUnknownEffect(GenerateImageArgs);

const errorResult = (message: string): CallToolResult => ({ content: [{ type: "text", text: message }], isError: true });

const generateTool = (args: unknown) =>
  Effect.gen(function* () {
    const config = yield* AppConfig;
    const decoded = yield* decodeArgs(args ?? {}, { onExcessProperty: "error" }).pipe(
      Effect.mapError((error) => ({ message: `invalid arguments: ${error.message}` })),
    );
    const { outcome, inline } = yield* generate(decoded, config.output?.inline_images ?? true);
    return {
      content: [
        { type: "text", text: summary(outcome) },
        ...inline.map((image) => ({ type: "image" as const, data: toBase64(image.data), mimeType: image.mimeType })),
      ],
      structuredContent: { ...outcome },
    } satisfies CallToolResult;
  }).pipe(Effect.catch((error) => Effect.succeed(errorResult(error.message))));

const listProvidersTool = Effect.gen(function* () {
  const registry = yield* Registry;
  const providers = { providers: yield* registry.infos };
  return {
    content: [{ type: "text", text: JSON.stringify(providers, null, 2) }],
    structuredContent: providers,
  } satisfies CallToolResult;
});

/** Answers one MCP request with a fresh server, since the transport is stateless. */
export const handleMcp = Effect.fn("Mcp.handle")(function* (request: Request) {
  const context = yield* Effect.context<Services>();
  const publicUrl = yield* PublicUrl;
  const run = <A>(effect: Effect.Effect<A, never, Services>) => Effect.runPromise(Effect.provideContext(effect, context));

  const server = new Server(
    {
      name: "ai-image-mcp",
      version: VERSION,
      icons: [{ src: `${publicUrl}/favicon.svg`, mimeType: "image/svg+xml", sizes: ["any"] }],
    },
    {
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      { name: "generate_image", description: GENERATE_DESCRIPTION, inputSchema: generateInputSchema },
      { name: "list_providers", description: LIST_DESCRIPTION, inputSchema: { type: "object", properties: {} } },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, (call) => {
    switch (call.params.name) {
      case "generate_image":
        return run(generateTool(call.params.arguments));
      case "list_providers":
        return run(listProvidersTool);
      default:
        return errorResult(`unknown tool ${call.params.name}`);
    }
  });

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: MAX_BODY_BYTES,
  });
  yield* Effect.promise(() => server.connect(transport));
  return yield* Effect.promise(() => transport.handleRequest(request));
});
