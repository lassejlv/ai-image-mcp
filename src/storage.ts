//! Persistence: saved logins, dashboard login progress, and redeemed OAuth codes in D1;
//! generated images as R2 objects with their metadata in D1.

import { Context, Effect, Layer, Option, Schema } from "effect";

import { LoginState } from "./auth/device.ts";
import { nowSecs, OAuthTokens } from "./auth/tokens.ts";
import { Bindings } from "./env.ts";
import { AppError } from "./http.ts";
import { extensionFor, type GeneratedImage, type ImageSettings } from "./image.ts";

/** A saved login and the version a compare-and-swap must match. */
export interface StoredGrant {
  readonly tokens: OAuthTokens;
  readonly version: number;
}

/** What a generation was, stored next to its images. */
export interface ImageRecord {
  readonly provider: string;
  readonly model: string;
  readonly prompt: string;
  readonly settings: ImageSettings;
}

/** A saved image as listed in the gallery. */
export interface StoredImage {
  readonly id: number;
  readonly name: string;
  readonly bytes: number;
  /** Unix seconds. */
  readonly created: number;
}

/** One image's bytes, streamed from R2. */
export interface ImageFile {
  readonly mimeType: string;
  readonly body: ReadableStream;
}

export interface StorageShape {
  readonly grantExists: (issuer: string) => Effect.Effect<boolean, AppError>;
  readonly loadGrant: (issuer: string) => Effect.Effect<Option.Option<StoredGrant>, AppError>;
  readonly saveGrant: (issuer: string, tokens: OAuthTokens) => Effect.Effect<void, AppError>;
  /**
   * Replaces the grant only if it is still at `version`. False when another request
   * changed it first, so a rotated refresh token is never overwritten by a stale one.
   */
  readonly replaceGrant: (issuer: string, tokens: OAuthTokens, version: number) => Effect.Effect<boolean, AppError>;
  /** Removes the grant. False when there was none. */
  readonly deleteGrant: (issuer: string) => Effect.Effect<boolean, AppError>;
  readonly loginState: (issuer: string) => Effect.Effect<Option.Option<LoginState>, AppError>;
  readonly setLoginState: (issuer: string, state: LoginState) => Effect.Effect<void, AppError>;
  readonly clearLoginState: (issuer: string) => Effect.Effect<void, AppError>;
  /** Saves generated images and returns their ids, in order. */
  readonly saveImages: (
    record: ImageRecord,
    images: ReadonlyArray<GeneratedImage>,
  ) => Effect.Effect<ReadonlyArray<number>, AppError>;
  /** The most recent images, newest first. */
  readonly listImages: (limit: number) => Effect.Effect<ReadonlyArray<StoredImage>, AppError>;
  readonly readImage: (id: string) => Effect.Effect<Option.Option<ImageFile>, AppError>;
  /** Marks an authorization code as redeemed until it expires. False when it already was. */
  readonly redeemCode: (jti: string, expiresAt: number) => Effect.Effect<boolean, AppError>;
}

export class Storage extends Context.Service<Storage, StorageShape>()("ai-image-mcp/Storage") {}

const GrantRow = Schema.Struct({ tokens: Schema.fromJsonString(OAuthTokens), version: Schema.Number });
const LoginRow = Schema.Struct({ state: Schema.fromJsonString(LoginState) });
const ImageRow = Schema.Struct({
  id: Schema.Number,
  prompt: Schema.String,
  mime_type: Schema.String,
  bytes: Schema.Number,
  created_at: Schema.Number,
});
const ObjectRow = Schema.Struct({ mime_type: Schema.String, object_key: Schema.String });

export const layer = Layer.effect(
  Storage,
  Effect.gen(function* () {
    const { DB: db, IMAGES: bucket } = yield* Bindings;

    const attempt = <A>(operation: string, run: () => Promise<A>) =>
      Effect.tryPromise({
        try: run,
        catch: (cause) => new AppError({ message: `${operation} failed: ${String(cause)}` }),
      });

    const first = <S extends Schema.Top & { readonly DecodingServices: never }>(
      operation: string,
      schema: S,
      statement: D1PreparedStatement,
    ) =>
      attempt(operation, () => statement.first()).pipe(
        Effect.flatMap((row) =>
          row === null
            ? Effect.succeedNone
            : Schema.decodeUnknownEffect(schema)(row).pipe(
                Effect.map(Option.some),
                Effect.mapError((error) => new AppError({ message: `${operation}: ${error.message}` })),
              ),
        ),
      );

    const grantExists = (issuer: string) =>
      attempt("reading a saved login", () =>
        db.prepare("SELECT 1 FROM oauth_grants WHERE issuer = ?").bind(issuer).first(),
      ).pipe(Effect.map((row) => row !== null));

    const loadGrant = (issuer: string) =>
      first(
        "reading a saved login",
        GrantRow,
        db.prepare("SELECT tokens, version FROM oauth_grants WHERE issuer = ?").bind(issuer),
      );

    const saveGrant = (issuer: string, tokens: OAuthTokens) =>
      attempt("saving a login", () =>
        db
          .prepare(
            "INSERT INTO oauth_grants (issuer, tokens, version, updated_at) VALUES (?1, ?2, 1, ?3) " +
              "ON CONFLICT (issuer) DO UPDATE SET tokens = excluded.tokens, version = version + 1, updated_at = excluded.updated_at",
          )
          .bind(issuer, JSON.stringify(tokens), nowSecs())
          .run(),
      ).pipe(Effect.asVoid);

    const replaceGrant = (issuer: string, tokens: OAuthTokens, version: number) =>
      attempt("saving a refreshed login", () =>
        db
          .prepare(
            "UPDATE oauth_grants SET tokens = ?1, version = version + 1, updated_at = ?2 WHERE issuer = ?3 AND version = ?4",
          )
          .bind(JSON.stringify(tokens), nowSecs(), issuer, version)
          .run(),
      ).pipe(Effect.map((result) => result.meta.changes > 0));

    const deleteGrant = (issuer: string) =>
      attempt("removing a login", () => db.prepare("DELETE FROM oauth_grants WHERE issuer = ?").bind(issuer).run()).pipe(
        Effect.map((result) => result.meta.changes > 0),
      );

    const loginState = (issuer: string) =>
      first(
        "reading a dashboard login",
        LoginRow,
        db.prepare("SELECT state FROM device_logins WHERE issuer = ?").bind(issuer),
      ).pipe(Effect.map(Option.map((row) => row.state)));

    const setLoginState = (issuer: string, state: LoginState) =>
      attempt("saving a dashboard login", () =>
        db
          .prepare(
            "INSERT INTO device_logins (issuer, state, updated_at) VALUES (?1, ?2, ?3) " +
              "ON CONFLICT (issuer) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at",
          )
          .bind(issuer, JSON.stringify(state), nowSecs())
          .run(),
      ).pipe(Effect.asVoid);

    const clearLoginState = (issuer: string) =>
      attempt("clearing a dashboard login", () =>
        db.prepare("DELETE FROM device_logins WHERE issuer = ?").bind(issuer).run(),
      ).pipe(Effect.asVoid);

    const saveImages = Effect.fn("Storage.saveImages")(function* (
      record: ImageRecord,
      images: ReadonlyArray<GeneratedImage>,
    ) {
      const ids: number[] = [];
      for (const image of images) {
        const key = `images/${crypto.randomUUID()}.${extensionFor(image.mimeType)}`;
        yield* attempt("saving an image", () =>
          bucket.put(key, image.data, { httpMetadata: { contentType: image.mimeType } }),
        );
        const row = yield* attempt("saving an image", () =>
          db
            .prepare(
              "INSERT INTO images (created_at, provider, model, prompt, revised_prompt, settings, mime_type, bytes, object_key) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
            )
            .bind(
              nowSecs(),
              record.provider,
              record.model,
              record.prompt,
              image.revisedPrompt ?? null,
              JSON.stringify(record.settings),
              image.mimeType,
              image.data.byteLength,
              key,
            )
            .first<{ id: number }>(),
        );
        if (row === null) return yield* new AppError({ message: "saving an image returned no id" });
        ids.push(row.id);
      }
      return ids;
    });

    const listImages = (limit: number) =>
      attempt("listing images", () =>
        db
          .prepare("SELECT id, prompt, mime_type, bytes, created_at FROM images ORDER BY created_at DESC, id DESC LIMIT ?")
          .bind(limit)
          .all(),
      ).pipe(
        Effect.flatMap((result) => Schema.decodeUnknownEffect(Schema.Array(ImageRow))(result.results)),
        Effect.mapError((error) => new AppError({ message: `listing images: ${error.message}` })),
        Effect.map((rows) =>
          rows.map((row) => ({
            id: row.id,
            name: `${row.id}-${short(row.prompt)}.${extensionFor(row.mime_type)}`,
            bytes: row.bytes,
            created: row.created_at,
          })),
        ),
      );

    const readImage = Effect.fn("Storage.readImage")(function* (id: string) {
      if (!/^\d+$/.test(id)) return Option.none<ImageFile>();
      const row = yield* first(
        "reading an image",
        ObjectRow,
        db.prepare("SELECT mime_type, object_key FROM images WHERE id = ?").bind(Number(id)),
      );
      if (Option.isNone(row)) return Option.none<ImageFile>();
      const object = yield* attempt("reading an image", () => bucket.get(row.value.object_key));
      return object === null
        ? Option.none<ImageFile>()
        : Option.some<ImageFile>({ mimeType: row.value.mime_type, body: object.body });
    });

    const redeemCode = (jti: string, expiresAt: number) =>
      attempt("redeeming an authorization code", () =>
        db.batch([
          db.prepare("DELETE FROM used_codes WHERE expires_at <= ?").bind(nowSecs()),
          db.prepare("INSERT OR IGNORE INTO used_codes (jti, expires_at) VALUES (?, ?)").bind(jti, expiresAt),
        ]),
      ).pipe(Effect.map((results) => (results[1]?.meta.changes ?? 0) > 0));

    return Storage.of({
      grantExists,
      loadGrant,
      saveGrant,
      replaceGrant,
      deleteGrant,
      loginState,
      setLoginState,
      clearLoginState,
      saveImages,
      listImages,
      readImage,
      redeemCode,
    });
  }),
);

/** The first few words of a prompt, for a readable gallery name. */
export const short = (prompt: string): string =>
  prompt
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== "")
    .slice(0, 6)
    .map((word) => word.toLowerCase())
    .join("-");
