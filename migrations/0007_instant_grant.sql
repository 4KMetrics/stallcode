-- One-time instant-login grant. Set to 1 by provisioning ONLY when the checkout
-- created a brand-new account (the email had no prior user); 0 when the email
-- already had an account. /checkout/return mints an instant session solely by
-- atomically consuming this flag, so a paid session can never mint a login into
-- a pre-existing (potential victim) account, and a replayed return URL is inert.
ALTER TABLE booth_pages ADD COLUMN instant_grant INTEGER NOT NULL DEFAULT 0;
