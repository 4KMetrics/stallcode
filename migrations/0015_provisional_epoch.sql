-- Session persistence split (#88). provisional_epoch is a SECOND revocation counter
-- alongside session_epoch. A post-checkout session (minted in checkout/return.ts from a
-- SELF-ASSERTED, unverified checkout email) is bound to provisional_epoch and stays
-- evictable. A verified sign-in (OTP / Google / magic-link) bumps ONLY provisional_epoch
-- — killing the provisional session — WITHOUT bumping session_epoch, so signing in on one
-- device no longer logs out verified sessions on the others. Logout-everywhere bumps both.
-- Backfill 0: existing verified sessions (checked against session_epoch) are unaffected.
-- (Migration gap 0014 is reserved for a sibling merge-train branch.)
ALTER TABLE users ADD COLUMN provisional_epoch INTEGER NOT NULL DEFAULT 0;
