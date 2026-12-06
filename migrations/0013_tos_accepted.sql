-- Provable ToS consent: record the epoch-ms moment a user first agreed to the Terms.
-- The consent NOTICE ("By publishing/signing in you agree…") already gates every
-- entry point; this column is the PROOF, so a disputed agreement can be evidenced.
-- Nullable: pre-existing users predate the stamp, and first-consent-wins — the write
-- guards on IS NULL so a later sign-in never overwrites the original agreement time.
ALTER TABLE users ADD COLUMN tos_accepted_at INTEGER;
