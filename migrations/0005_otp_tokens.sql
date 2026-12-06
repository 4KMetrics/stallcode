CREATE TABLE otp_tokens (
  token_hash TEXT PRIMARY KEY,   -- sha256(lower(email) + ":" + code)
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_otp_user ON otp_tokens(user_id);
