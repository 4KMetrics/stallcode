-- Idempotent OTP resend (docs/superpowers/specs/2026-07-18-vendor-auth-simplify-design.md §1):
-- the live code is stored AES-256-GCM-encrypted (base64(iv||ct), key OTP_ENC_KEY)
-- so a re-request can re-send it verbatim instead of invalidating it. Nullable:
-- legacy rows lack it and are simply replaced on the next request.
ALTER TABLE otp_tokens ADD COLUMN code_enc TEXT;
