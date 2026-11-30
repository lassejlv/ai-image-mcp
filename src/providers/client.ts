//! Connection details and request helpers every provider implementation shares.

import { Duration, Effect } from "effect";
import type { HttpClient } from "effect/http";

import { type Auth, type Bearer, bearer } from "../auth/index.ts";
import type { Bindings } from "../env.ts";
import { AppError, type Failure, isUnauthorized } from "../http.ts";
import type { Storage } from "../storage.ts";

/** What a provider call may need: outgoing HTTP, API-key secrets, and saved logins. */
export type Deps = HttpClient.HttpClient | Bindings | Storage;

export interface Client {
  readonly name: string;
  readonly baseUrl: string;
  readonly auth: Auth;
  /** How long one request may take; high-quality generations can take minutes. */
  readonly timeout: Duration.Duration;
}

export const url = (client: Client, path: string): string =>
  `${client.baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;

/** Runs `call` with the current credential, retrying once with a refreshed OAuth token on 401. */
export const authorized = <A>(
  client: Client,
  call: (bearer: Bearer) => Effect.Effect<A, Failure, Deps>,
): Effect.Effect<A, Failure, Deps> =>
  Effect.gen(function* () {
    const first = yield* bearer(client.auth, false);
    return yield* call(first).pipe(
      Effect.catchIf(
        (error) => first.refreshable && isUnauthorized(error),
        () => Effect.flatMap(bearer(client.auth, true), call),
      ),
    );
  }).pipe(
    Effect.timeoutOrElse({
      duration: client.timeout,
      orElse: () =>
        Effect.fail(
          new AppError({ message: `${client.name} did not answer within ${Duration.format(client.timeout)}` }),
        ),
    }),
  );

/** Model ids ordered newest first by their creation time, then by id, without duplicates. */
export const newestFirst = (models: ReadonlyArray<readonly [created: number, id: string]>): string[] => {
  const sorted = [...models].sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]));
  return [...new Set(sorted.map(([, id]) => id))];
};

export type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Merges `patch` into `target`: objects merge key by key, anything else replaces. */
export const mergeJson = (target: JsonObject, patch: JsonObject | undefined): JsonObject => {
  for (const [key, value] of Object.entries(patch ?? {})) {
    const existing = target[key];
    target[key] = isObject(existing) && isObject(value) ? mergeJson({ ...existing }, value) : value;
  }
  return target;
};

/** Inserts `value` under `key` when it is set. */
export const put = (body: JsonObject, key: string, value: unknown): void => {
  if (value !== undefined) body[key] = value;
};
