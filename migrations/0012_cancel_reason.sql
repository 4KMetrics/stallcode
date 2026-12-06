-- Distinguish a vendor's own cancellation from a failed-card lapse so the renewal
-- reminder copy doesn't nag a self-canceled vendor to "renew to bring it back"
-- (dunning copy meant for a recoverable card failure). Set at lapse time from the
-- Stripe customer.subscription.deleted event's cancellation_details.reason:
-- 'user' (cancellation_requested) vs 'payment' (dunning/card). NULL = never canceled.
ALTER TABLE booth_pages ADD COLUMN cancel_reason TEXT;
