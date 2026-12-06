# StallCode

> One printable QR for your market stall — payments, socials, and email in one scan.

StallCode is a hosted link page plus QR code for market-stall, craft-fair, and
farmers-market vendors. A vendor prints one QR code for their booth; it points to
a page they edit from their phone at any time, so nothing has to be reprinted.

The hosted service runs at **https://stallco.de**, operated by 4KM LLC. This
repository is the full source of that service.

## Architecture

One Cloudflare Worker serves everything: marketing site, builder, dashboard,
auth, APIs, and vendor booth pages.

- **Astro 7** with `@astrojs/cloudflare` and a custom entry (`src/worker.ts`)
  that adds security headers, canonical-host redirects, and native Cron Triggers.
- **D1** is the source of truth and holds the rate-limit counters. **KV** caches
  rendered booth pages. **R2** stores vendor-uploaded logos.
- **Stripe** for subscriptions and one-time payments, verified by signed webhooks.
- **Resend** for transactional email (sign-in codes, claim links, lifecycle mail).
- **Telemetry**: curated events pushed to Grafana Loki with email addresses
  redacted before they leave the Worker. Stored Workers Logs are switched off
  in `wrangler.toml`; `wrangler tail` shows live output.
- Booth pages ship with `script-src 'none'`: no client JavaScript at all.

The living architecture map, with entry points, call sequences, storage
ownership, and provider boundaries, is in
[`docs/audits/code-system-workflow-diagram/index.html`](docs/audits/code-system-workflow-diagram/index.html).

## Development

```bash
npm ci
npx astro check     # typecheck
npx vitest run      # unit and integration tests against real Miniflare D1/KV
npm run build       # builds to dist/
npm run e2e         # Playwright (chromium + webkit) against a local Worker
```

Local runs need no real credentials: `npm run e2e` writes dummy secrets, and
[`docs/runbook-local-smoke.md`](docs/runbook-local-smoke.md) walks through a
full local smoke test.

## Running your own copy

You need a Cloudflare account, a Stripe account, and a Resend account.

1. Create a D1 database, a KV namespace, and an R2 bucket, then put their ids
   in `wrangler.toml` (the committed values are placeholders). Set the route,
   `PUBLIC_SITE_URL`, `EMAIL_FROM`, and `CF_ZONE_ID` to your own domain.
2. Set the Worker secrets with `wrangler secret put`:
   `SESSION_HMAC_SECRET`, `OTP_ENC_KEY`, `STRIPE_SECRET_KEY`,
   `STRIPE_WEBHOOK_SECRET`, `RESEND_API_KEY`, `CF_API_TOKEN`, `CRON_SECRET`,
   `ADMIN_SECRET`. The Grafana Loki variables are optional; telemetry is a
   no-op without them.
3. Apply migrations and deploy:
   `npm run build && npm run deploy:prod`.
4. Point a Stripe webhook at `https://<your-domain>/api/webhooks/stripe` for
   `checkout.session.completed`, `checkout.session.expired`, `invoice.paid`,
   `customer.subscription.deleted`, and `charge.refunded`.

QR rendering is CPU-heavy. On the Workers Free plan, large uncached renders can
intermittently fail with Cloudflare Error 1102; the Workers Paid plan removes
that ceiling.

The domain `stallco.de` and the StallCode name appear throughout the code and
copy. If you run your own copy, use your own name and domain (see Trademark).

## Documentation

| Doc | What |
|---|---|
| [`docs/agent-tooling.md`](docs/agent-tooling.md) | Start here: stack, commands, the landmines that cost real debugging time, process rules |
| [`docs/audits/code-system-workflow-diagram/index.html`](docs/audits/code-system-workflow-diagram/index.html) | Living architecture map |
| [`docs/security.md`](docs/security.md) | Security posture and audit trail |
| [`docs/telemetry-design.md`](docs/telemetry-design.md) | Telemetry events, redaction, dashboards, alerts |
| [`docs/runbook.md`](docs/runbook.md) | Incident response: DDoS, Stripe, D1, abuse |
| [`docs/adr/`](docs/adr/) | Architecture decision records |
| [`docs/grafana/`](docs/grafana/) | Dashboard JSON and alert rules |

This repository is a snapshot of a private working repository. Some code
comments and docs mention internal planning documents (launch checklists, cost
ledgers, design plans) that are not published here.

## How it was built

StallCode was built by one person directing AI coding agents. `AGENTS.md` and
`docs/agent-tooling.md` are the context those agents read, and the process
rules in that file (test first, branch and pull request for everything, green
CI before merge) applied to agents and humans alike.

## Security

Please report vulnerabilities privately; see [`SECURITY.md`](SECURITY.md).

## Licence

Copyright (C) 2024-2026 4KM LLC.

This program is free software: you can redistribute it and/or modify it under
the terms of the GNU Affero General Public License, version 3, as published by
the Free Software Foundation. It is distributed without any warranty. See
[`LICENSE`](LICENSE) for the full text.

In practice: you may run, study, and modify this code, but if you offer a
modified version to others over a network, you must make your modified source
available to them under the same licence.

## Trademark

"StallCode", the StallCode logo, and the `stallco.de` domain are not covered by
the licence above. You may not use them to name or promote your own deployment
or a derived product.
