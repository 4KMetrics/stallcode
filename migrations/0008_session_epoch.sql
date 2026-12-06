-- Revocable sessions. Every session token carries the user's session_epoch at
-- mint time; verification rejects a token whose epoch is behind the user's current
-- one. A proof-of-possession login (OTP / Google / magic-link) bumps this, which
-- evicts every earlier session — including a provisional instant-checkout session
-- an attacker may have obtained by paying with a not-yet-registered email.
ALTER TABLE users ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 0;
