//! GPT Image through a ChatGPT plan, via the Images endpoints of the Codex backend
//! (`chatgpt.com/backend-api/codex`) that the Codex CLI's image tool calls.
//!
//! chatgpt.com answers requests from Cloudflare Workers with a 403 "blocked" page, so with
//! `CODEX_RELAY_URL` set, requests go through the relay in `relay/` on a non-Cloudflare
//! host instead, authenticated with `CODEX_RELAY_SECRET`.

import { Effect } from "effect";
import { HttpClientRequest } from "effect/http";

import { Bindings, readVar } from "../env.ts";
import { fail, HttpStatusError, json, jsonBody } from "../http.ts";
import { dataUri, type ImageRequest } from "../image.ts";
import { authorized, type Client, type JsonObject, mergeJson, put, url } from "./client.ts";
import { ImagesResponse, intoImages } from "./images-api.ts";

/** The client name the Codex backend expects in the `originator` header. */
const ORIGINATOR = "codex_cli_rs";

const BLOCKED_HINT =
  "chatgpt.com blocks requests from Cloudflare Workers; run the relay in relay/ on another host and set CODEX_RELAY_URL and CODEX_RELAY_SECRET";

export const requestBody = (request: ImageRequest): JsonObject => {
  const s = request.settings;
  const body: JsonObject = { model: request.model, prompt: request.prompt };
  put(body, "n", s.n);
  put(body, "size", s.size);
  put(body, "quality", s.quality);
  put(body, "background", s.background);
  if (request.inputImages.length > 0) {
    body.images = request.inputImages.map((image) => ({ image_url: dataUri(image) }));
  }
  return mergeJson(body, s.extra);
};

export const generate = Effect.fn("Codex.generate")(function* (client: Client, request: ImageRequest) {
  const env = yield* Bindings;
  const relayUrl = readVar(env, "CODEX_RELAY_URL");
  const relaySecret = readVar(env, "CODEX_RELAY_SECRET");
  if (relayUrl !== undefined && relaySecret === undefined) {
    return yield* fail("CODEX_RELAY_URL is set but CODEX_RELAY_SECRET is not");
  }
  const target = relayUrl === undefined ? client : { ...client, baseUrl: relayUrl };
  const body = requestBody(request);
  const path = request.inputImages.length === 0 ? "images/generations" : "images/edits";
  const response = yield* authorized(target, (bearer) => {
    let sent = HttpClientRequest.post(url(target, path)).pipe(
      HttpClientRequest.bearerToken(bearer.token),
      HttpClientRequest.setHeader("originator", ORIGINATOR),
      jsonBody(body),
    );
    if (bearer.accountId) sent = HttpClientRequest.setHeader(sent, "ChatGPT-Account-ID", bearer.accountId);
    if (relaySecret !== undefined) sent = HttpClientRequest.setHeader(sent, "X-Relay-Secret", relaySecret);
    return json(client.name, ImagesResponse, sent);
  }).pipe(
    Effect.mapError((error) =>
      relayUrl === undefined && error._tag === "HttpStatusError" && error.status === 403 && /<html/i.test(error.message)
        ? new HttpStatusError({ status: 403, message: `${client.name} returned HTTP 403: ${BLOCKED_HINT}` })
        : error,
    ),
  );
  return yield* intoImages(response);
});
