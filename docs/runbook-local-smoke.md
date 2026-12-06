# Historical Plan 1 Deploy & Smoke Handoff

> Historical implementation record. Its old-host commands are superseded by
> the domain-cutover runbook (operator's private repo); do not use this file for production changes.

Plan 1 (the build→pay→provision→view→edit core loop) is implemented, tested (46 passing / 1 intentionally skipped), type-checked clean, and committed on branch `worktree-brainstorm+qr-product`. Everything was built and verified **locally against Miniflare + Stripe-mocked tests**. The steps below are the ones that need **your** Cloudflare account and Stripe keys — they were deliberately deferred from automated execution.

## 1. Provision real Cloudflare resources (one-time)

```bash
npx wrangler login                      # if not already authed
npx wrangler d1 create qr_db            # copy the printed database_id
npx wrangler kv namespace create KV     # copy the printed id
npx wrangler r2 bucket create qr-assets
```

Then edit `wrangler.toml` and replace the two placeholders:
- `database_id = "local-placeholder-id"` → the real D1 id
- KV `id = "local-placeholder-kv-id"` → the real KV id

Apply migrations to the remote D1:
```bash
npm run migrate:remote
```

## 2. Set secrets (Cloudflare Pages)

```bash
npx wrangler pages secret put STRIPE_SECRET_KEY        # sk_test_... then sk_live_... later
npx wrangler pages secret put STRIPE_WEBHOOK_SECRET     # whsec_... (from `stripe listen` or the dashboard endpoint)
npx wrangler pages secret put RESEND_API_KEY            # re_... (magic-link email — wiring of the send call is stubbed; see §6)
npx wrangler pages secret put SESSION_HMAC_SECRET       # generate: openssl rand -hex 32
npx wrangler pages secret put CF_API_TOKEN              # zone token with Cache Purge permission
npx wrangler pages secret put CF_ZONE_ID                # the stallco.de zone id
```

## 3. Local end-to-end smoke (before deploying)

```bash
npm run migrate:local
npm run dev                                                   # terminal 1 (wrangler pages dev + astro)
stripe listen --forward-to localhost:8788/api/webhooks/stripe # terminal 2 — copy the whsec_ it prints into the local secret
```

Walk the loop in a browser:
1. `http://localhost:8788/` → "Build your booth page".
2. Slug `jordan` → confirm "✓ available"; add a name + 2 links.
3. "Publish — $14" → Stripe test checkout, card `4242 4242 4242 4242`, any future expiry/CVC.
4. The `stripe listen` terminal should show `checkout.session.completed` → 200.
5. Visit `http://localhost:8788/jordan` → the booth page renders your name + links.
6. Confirm rows: `npx wrangler d1 execute qr_db --local --command "SELECT slug,status FROM booth_pages"`.

Slug-permanence check:
```bash
npx wrangler d1 execute qr_db --local --command "INSERT INTO slug_tombstones (slug,reason,tombstoned_at) VALUES ('jordan','archived_expired',0)"
```
Then typing `jordan` in the builder should report "taken". (Delete the tombstone row afterward.)

## 4. Deploy

```bash
npm run build
npx wrangler pages deploy ./dist          # or connect the repo to CF Pages for git-push deploys
```

Point `stallco.de` at the Pages project and provision its certificate. Register
the Stripe webhook endpoint `https://stallco.de/api/webhooks/stripe` in the
Stripe dashboard and copy its signing secret into `STRIPE_WEBHOOK_SECRET`.

## 5. What Plan 1 deliberately does NOT include (later plans)

- **Plan 2 — Print readiness:** PNG/PDF export, "Scan me" labels, the print-QA chain, on-device scan panel. (The PNG path is the 1 skipped test — `qrcode`'s canvas renderer isn't available in the Workers runtime; SVG works today.)
- **Plan 3 — QR looks:** superseded; current Ink and My brand looks are included with the booth subscription.
- **Plan 4 — Lifecycle & jobs:** renewal reminders, read-only/archive/tombstone scheduled transitions, the Stripe-verified reservation cleanup Worker, scan aggregation, D1 backups (GitHub Actions cron).
- **Plan 5 — Security/abuse/ops:** Safe Browsing on link save, URL-scheme allowlist at the *input* layer (Plan 1 has the render-sink `safeHref` defense), abuse reports + takedown, admin tooling, audit log, data-retention jobs, hosted observability/alerting.

## 6. Known stubs / follow-ups inside Plan 1's scope

- **Magic-link email IS wired** (`src/lib/email.ts` + the
  `checkout.session.completed` handler): on first provision it creates a
  `magic_link_tokens` row (7-day `claim_handoff` TTL) and sends the claim link
  via Resend from `StallCode <hello@stallco.de>`. Set `RESEND_API_KEY` and verify
  the `stallco.de` sending domain before deployment.
- **PNG QR** download is SVG-only for now (see Plan 2).
- **Cache purge** (`/api/links`) calls the CF API with `CF_API_TOKEN`/`CF_ZONE_ID`; it no-ops locally and is fire-and-forget in prod (the 1-hour TTL is the backstop).

## Test / verify commands

```bash
npx vitest run     # 54 pass, 1 skip
npx astro check    # 0 errors
npm run build      # Complete
```

## 7. Plan 2 (print/export) checks

On `/new`, typing a valid slug shows a live QR preview; `/api/qr?slug=<slug>&format=png|svg|pdf&size=2|4|6` downloads the asset; scanning the preview or printed PDF with a phone reads `stallco.de/<slug>`.
