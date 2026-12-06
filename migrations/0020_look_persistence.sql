-- LOOK PERSISTENCE (plan-feat-look-step.md, Task 3): the exact look a buyer paid
-- for (or a vendor saved) must render forever, deterministically, from storage —
-- never from a client-suppliable query param at delivery time. All columns are
-- nullable and additive: every existing row (and every row inserted before its
-- writer lands) keeps rendering exactly as it does today (plain / query-driven).
--
-- one_shot_purchases: dark_hex/light_hex mirror the checkout metadata Task 2 already
-- validates+emits (isValidQrColorPair); the webhook re-validates before storing
-- (defense in depth) and stores NULL rather than an unverified pair. logo_key is
-- schema-only here — the logo pipeline itself is a future task.
ALTER TABLE one_shot_purchases ADD COLUMN dark_hex TEXT;
ALTER TABLE one_shot_purchases ADD COLUMN light_hex TEXT;
ALTER TABLE one_shot_purchases ADD COLUMN logo_key TEXT;

-- booth_pages: the vendor's saved QR look (Task 5 writes these; the /api/qr slug
-- render path reads them as the DEFAULT when no ?style=/&dark=/&light= override is
-- given, decode-gated same as any paid style). qr_logo_key is schema-only for now.
ALTER TABLE booth_pages ADD COLUMN qr_style TEXT;
ALTER TABLE booth_pages ADD COLUMN qr_dark TEXT;
ALTER TABLE booth_pages ADD COLUMN qr_light TEXT;
ALTER TABLE booth_pages ADD COLUMN qr_logo_key TEXT;
