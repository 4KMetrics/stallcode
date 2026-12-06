-- One purchase per (page, sku): makes the "one style pack per page" invariant a
-- storage-level guarantee so two concurrent checkout.session.completed deliveries
-- can't both insert — the loser hits UNIQUE and is routed to the refund branch.
-- Also holds for sku='base' (one provision per page).
CREATE UNIQUE INDEX uq_purchases_page_sku ON purchases(page_id, sku);
