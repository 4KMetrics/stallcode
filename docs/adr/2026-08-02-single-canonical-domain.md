# ADR: One customer-facing StallCode domain

- **Status:** Accepted
- **Date:** 2026-08-02
- **Decision owner:** 4KM LLC
- **Tracking:** GitHub issue #217

## Context

StallCode split the product across a former application origin and `stallco.de`.
That made one product appear to have two identities and introduced host-specific
URL generation, redirects, cookies, cache keys, provider settings, and operational
reasoning.

## Decision

`https://stallco.de` is the only canonical customer-facing origin. Marketing,
signup, authentication, dashboard, checkout returns, APIs, vendor pages, contact
cards, QR downloads, emails, and SEO all use it.

The Worker is named `stallcode` and remains the application boundary.
`PUBLIC_SITE_URL` is the single base URL; `PUBLIC_APP_URL` is removed. There is no
compatibility route or redirect for the former hostname. The repository, package,
preview target, telemetry label, generated links, and documentation use the
StallCode identity only.

## Consequences

- Existing printed booth QR codes keep working because they already target
  `stallco.de/<slug>`.
- Existing `__Host-session` cookies from the former origin cannot cross origins.
  Vendors authenticate again on `stallco.de`; no cookie migration is attempted.
- Bookmarks, receipts, unsubscribe links, and API clients using the former
  hostname stop working when its DNS and Worker route are removed. This is an
  accepted consequence of the owner's “everything means everything” decision.
- Top-level application paths are reserved from vendor slugs.
- Rendered booth HTML initially moved to `page:v2:<slug>` so pre-cutover footer
  HTML could not be served. Renderer-contract changes advance that namespace;
  the current key is `page:v3:<slug>`. Lifecycle and privacy deletion retain
  every prior generation as a deletion target.
- Stripe, OAuth if enabled, Turnstile if enabled, Resend links, Web Analytics,
  synthetics, and external listings must use `stallco.de` before production
  cutover.
- Rollback may use only a known-good `stallcode` Worker version. Re-enabling a
  pre-cutover split-host build would restore the rejected identity.
- The Loki service identifier changes to `stallcode`. This ADR does not select or
  redesign the observability pipeline; that remains an owner-led reliability
  design decision.

## Rejected alternative

Keeping separate app and vendor domains was rejected because it preserved the
product and operational ambiguity this decision removes.
