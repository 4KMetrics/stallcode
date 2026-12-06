-- One-shot custom tier ($3.99): the buyer picks a QR style at checkout, carried
-- through Stripe metadata into this column so the delivery email + the session-gated
-- download (api/oneshot/qr.ts) render the PURCHASED style. Nullable: every existing
-- one-shot row and the plain $2.99 tier leave it NULL, which the render path treats
-- as the free 'plain' style. The value is validated against the style registry
-- (lib/styles getStyle, which falls back to plain) at both the checkout and render
-- boundaries, so a bogus/removed id can never render an unverified code.
ALTER TABLE one_shot_purchases ADD COLUMN style_id TEXT;
