-- Fixed-window rate-limit counters. They live in D1 (not KV) because one
-- upsert can read, decide and count atomically; KV get-then-put let parallel
-- requests all read the same count and pass. key = "<limiter>:<sha256 of ip
-- or email>" — never a raw IP or address. Expired rows are swept by the
-- cleanup cron job.
CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
