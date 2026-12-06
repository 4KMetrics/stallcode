-- migrations/0001_core.sql

CREATE TABLE users (
  id          TEXT PRIMARY KEY,
  email       TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL
);

CREATE TABLE booth_pages (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id),
  slug            TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL DEFAULT '',
  tagline         TEXT NOT NULL DEFAULT '',
  avatar_url      TEXT,
  theme           TEXT NOT NULL DEFAULT 'default',
  status          TEXT NOT NULL,
  expires_at      INTEGER NOT NULL,
  style_pack_unlocked INTEGER NOT NULL DEFAULT 0,
  archived_snapshot   TEXT,
  handoff_token   TEXT UNIQUE,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX idx_booth_pages_status_expires ON booth_pages(status, expires_at);
CREATE INDEX idx_booth_pages_user ON booth_pages(user_id);

CREATE TABLE slug_reservations (
  slug              TEXT PRIMARY KEY,
  handoff_token     TEXT NOT NULL UNIQUE,
  stripe_session_id TEXT NOT NULL UNIQUE,
  expires_at        INTEGER NOT NULL,
  created_at        INTEGER NOT NULL
);
CREATE INDEX idx_slug_reservations_expires ON slug_reservations(expires_at);

CREATE TABLE slug_tombstones (
  slug          TEXT PRIMARY KEY,
  reason        TEXT NOT NULL,
  tombstoned_at INTEGER NOT NULL
);

CREATE TABLE link_blocks (
  id          TEXT PRIMARY KEY,
  page_id     TEXT NOT NULL REFERENCES booth_pages(id),
  type        TEXT NOT NULL DEFAULT 'link',
  position    INTEGER NOT NULL,
  payload     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX idx_link_blocks_page_position ON link_blocks(page_id, position);

CREATE TABLE purchases (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id),
  page_id           TEXT REFERENCES booth_pages(id),
  sku               TEXT NOT NULL,
  amount_cents      INTEGER NOT NULL,
  stripe_session_id TEXT NOT NULL UNIQUE,
  purchased_at      INTEGER NOT NULL,
  expires_at        INTEGER
);
CREATE INDEX idx_purchases_user_time ON purchases(user_id, purchased_at);

CREATE TABLE paid_unfulfilled (
  id                TEXT PRIMARY KEY,
  stripe_session_id TEXT NOT NULL UNIQUE,
  customer_email    TEXT,
  metadata_json     TEXT,
  status            TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  resolved_at       INTEGER
);
CREATE INDEX idx_paid_unfulfilled_status_time ON paid_unfulfilled(status, created_at);
