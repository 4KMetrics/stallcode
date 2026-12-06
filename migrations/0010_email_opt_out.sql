-- GDPR Art.21 right-to-object for the monthly scan-report retention email.
-- Transactional/account-status email (OTP, claim, lapse notices) is not gated
-- on this — only the marketing-shaped monthly nudge and pre-renewal reminder.
ALTER TABLE users ADD COLUMN email_opt_out INTEGER NOT NULL DEFAULT 0;
