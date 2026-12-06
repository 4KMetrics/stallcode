-- Subscription linkage: invoice.paid / customer.subscription.deleted webhooks
-- find the page by its Stripe subscription id.
ALTER TABLE booth_pages ADD COLUMN stripe_subscription_id TEXT;
CREATE INDEX idx_booth_pages_subscription ON booth_pages(stripe_subscription_id);
