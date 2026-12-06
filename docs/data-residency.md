# Data residency decision (V1)

**Decision (2026-07-02): V1 is default-jurisdiction (no D1 `jurisdiction` constraint),
with go-to-market limited to local, in-person US markets.**

Context: the council's privacy seat flagged that the D1 binding declares no
jurisdiction while the product is EU-plausible. Cloudflare D1 supports
`jurisdiction = "eu"` **only at database creation** — the existing `qr_db` cannot
be converted in place, so "add one line to wrangler.toml" is not actually available.

Rationale:
- The V1 acquisition channel is face-to-face canvassing at local (US) markets.
  No EU marketing, no EU-targeted copy.
- Stripe and Resend (the PII processors) have their own transfer frameworks;
  the Resend DPA signing is a separate launch gate.

Revisit triggers — create an EU-jurisdiction D1 (new DB + export/import) and
migrate BEFORE any of:
- marketing to EU vendors (ads, EU market outreach, localized copy);
- a second organic EU signup (one stray signup → honor DSARs manually; two →
  the "EU-plausible" hypothesis is real);
- adding any data category beyond email + business links.

DSAR handling meanwhile: `POST /api/admin/delete-user` erases/redacts across
D1+KV+R2+Stripe regardless of where the requester lives (`docs/runbook.md` §10).
