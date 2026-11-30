-- Saved subscription logins. `version` lets concurrent refreshes detect each other.
CREATE TABLE oauth_grants (
    issuer TEXT PRIMARY KEY,
    tokens TEXT NOT NULL,
    version INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Dashboard device-code logins in progress, polled by the browser.
CREATE TABLE device_logins (
    issuer TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Generated images. The bytes live in R2 under object_key.
CREATE TABLE images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    prompt TEXT NOT NULL,
    revised_prompt TEXT,
    settings TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    object_key TEXT NOT NULL
);

CREATE INDEX images_created_at_idx ON images (created_at DESC);

-- Redeemed OAuth authorization codes, kept until they expire so each is used once.
CREATE TABLE used_codes (
    jti TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
);
