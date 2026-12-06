-- The one-shot QR product (TASK #27): pay once, get a static QR encoding the
-- BUYER'S OWN url. No hosted page, no account — the stripe_session_id IS the bearer
-- credential the download endpoint checks against (see /api/oneshot/qr).
--
-- UNIQUE(stripe_session_id) is the webhook idempotency key, same as purchases (0009):
-- a replayed checkout.session.completed hits the constraint, INSERT OR IGNORE no-ops,
-- and the delivery email is sent only on the first (changes===1) insert.
--
-- payment_intent is stored so charge.refunded (which carries no session id, only the
-- PaymentIntent) can map back to the row and flip refunded=1 — the download endpoint
-- then 403s. It is nullable: a $0/no_payment_required session has none, and a refund
-- of a $0 charge is moot.
CREATE TABLE one_shot_purchases (
  id                TEXT PRIMARY KEY,
  stripe_session_id TEXT NOT NULL UNIQUE,
  payment_intent    TEXT,
  email             TEXT NOT NULL,
  url               TEXT NOT NULL,
  sku               TEXT NOT NULL,
  refunded          INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL
);
-- charge.refunded looks the row up by PaymentIntent.
CREATE INDEX idx_one_shot_payment_intent ON one_shot_purchases(payment_intent);
