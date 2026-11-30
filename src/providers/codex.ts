//! GPT Image through a ChatGPT plan, via the Images endpoints of the Codex backend
//! (`chatgpt.com/backend-api/codex`) that the Codex CLI's image tool calls.

import { Effect } from "effect";
import { HttpClientRequest } from "effect/http";

import { json, jsonBody } from "../http.ts";
import { dataUri, type ImageRequest } from "../image.ts";
import { authorized, type Client, type JsonObject, mergeJson, put, url } from "./client.ts";
import { ImagesResponse, intoImages } from "./images-api.ts";

/** The client name the Codex backend expects in the `originator` header. */
const ORIGINATOR = "codex_cli_rs";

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
  const body = requestBody(request);
  const path = request.inputImages.length === 0 ? "images/generations" : "images/edits";
  const response = yield* authorized(client, (bearer) => {
    let sent = HttpClientRequest.post(url(client, path)).pipe(
      HttpClientRequest.bearerToken(bearer.token),
      HttpClientRequest.setHeader("originator", ORIGINATOR),
      jsonBody(body),
    );
    if (bearer.accountId) sent = HttpClientRequest.setHeader(sent, "ChatGPT-Account-ID", bearer.accountId);
    return json(client.name, ImagesResponse, sent);
  });
  return yield* intoImages(response);
});
