# StallCode Incident Runbook

One page, five failure modes. Order inside each entry: **detect → mitigate → diagnose**.
Mitigate first; root-cause after the customer is unblocked. Deploy/DNS setup lives in
the launch runbook (operator's private repo); this file is for things breaking in production.

Everything here assumes solo on-call. Alert channels: `[stallcode-ops]` email
(ops-watch cron) and — for scheduled jobs — telemetry `outcome:"failed"` events
plus the Cloudflare dashboard (Workers → Cron Triggers), since scheduling is now
native CF Cron Triggers (`src/worker.ts`), not the retired GitHub Actions workflow.

---

## 0. Bad deploy (self-inflicted) — roll back first, debug second

**Detect:** you just deployed and something core broke (publish 500s, pages error,
webhook 4xx/5xx in Stripe).

**Mitigate — do NOT debug forward at 3am:**
```bash
npx wrangler versions list
npx wrangler versions deploy <known-good-single-domain-version-id>
```
**Domain-cutover caveat:** after the 2026-08-02 host migration, never use an
unqualified `wrangler rollback`; the previous version may restore split-host
redirects and loop. Follow the domain-cutover runbook (operator's private repo).

**Schema caveat:** migrations are forward-only — rollback restores the code, not the schema.
A deploy that ran a new migration needs a data plan before rolling back (usually the
old code tolerates the new columns/indexes; triggers/UNIQUEs added here were chosen
to be backward-compatible). Debug the root cause after prod is back.

## 1. Stripe webhook delivery failures

**Detect:** Stripe Dashboard → Developers → Webhooks → endpoint shows red failures;
or a customer paid but got no page (ops-watch email / `paid_unfulfilled` rows).

**Mitigate:** Stripe retries automatically for 72h — the handler is idempotent, so
retries are safe. For an event past retries: Dashboard → Webhooks → event → "Resend".

**Diagnose:**
- 400 "bad signature" → `STRIPE_WEBHOOK_SECRET` doesn't match the endpoint's signing
  secret (rotated recently?). `wrangler secret put STRIPE_WEBHOOK_SECRET`, redeploy.
- Event type missing → the endpoint must subscribe to `checkout.session.completed`,
  `checkout.session.expired`, `invoice.paid`, `customer.subscription.deleted`,
  `charge.refunded`.
- 5xx → check Worker logs (`wrangler tail`) and D1 status.

## 2. D1 unavailability / data loss

**Detect:** every page 500s, `wrangler d1 execute` fails, Cloudflare status page.

**Mitigate:** published booth pages keep serving from KV (the read path only falls
back to D1 on a KV miss) — vendor pages mostly stay up. Publishing/auth/billing are
down until D1 returns; nothing to do but wait on a Cloudflare incident.

**Recover data:**
1. First choice: **D1 Time Travel** (30-day PITR, zero setup):
   `wrangler d1 time-travel restore qr_db --timestamp=<unix>`
2. Fallback: weekly encrypted snapshot in R2 (`qr-backups/d1-YYYYMMDD.sql.age`).
   Decrypt on the machine that holds the age key (deliberately NOT in GitHub):
   `age -d -i ~/.age/stallcode.txt d1-YYYYMMDD.sql.age > snapshot.sql`, then
   `wrangler d1 execute qr_db --remote --file snapshot.sql` into a fresh DB.
3. The monthly `restore-drill` workflow proves the snapshot loads; do a manual
   decrypt check quarterly (the drill can't — no key in CI). Run the drill on
   demand with `gh workflow run d1-backup -f drill=true`.
   **Last manual decrypt check: `(never — due with the first quarterly pass after launch)`**
   ← overwrite this line each quarter; a stale date here is a tracked risk, not a chore.

## 3. Payments-system outage (Stripe down)

**Detect:** checkout redirects fail / Stripe status page.

**Mitigate:** existing pages are unaffected (entitlements are local in D1). New
purchases fail visibly at Stripe's hosted page — no partial states are possible
because provisioning only happens on `checkout.session.completed`. Nothing to
clean up; sell again when Stripe recovers.

**Watch after recovery:** late webhook deliveries will provision normally (7-day
claim-token TTL absorbs the delay). Check `paid_unfulfilled` once recovered.

## 4. Email delivery failure (Resend)

**Detect:** Resend dashboard bounce/block spike; vendor reports no OTP/claim email.

**Mitigate:**
- Sign-in stuck: sign-in and claim links both ride Resend — there is no side
  door by design. 180-day sessions mean most vendors are already signed in, so
  blast radius is limited to vendors actively trying to sign in during the
  outage. Mitigation is waiting out the incident (check status.resend.com) —
  do not improvise an alternate auth path mid-incident.
- Claim email lost: mint a fresh link — the magic-link token is only in the email,
  so re-run the send: find the user, then use the admin resend flow (or re-trigger
  from the Stripe event "Resend" which is idempotent and re-sends only on first
  provision — for an already-provisioned page, create a new OTP sign-in instead).

**Diagnose:** domain DNS (SPF/DKIM) in Resend dashboard; API key validity; per-email
errors are swallowed by design (check `wrangler tail` for `email failed` lines).

## 5. paid_unfulfilled queue (paid, got nothing)

**Detect:** daily `[stallcode-ops]` email from the ops-watch cron (also Phase 7 of
the private launch checklist on day 1). New rows use `needs_manual_resolution` for a paid checkout
that could not provision. Historical `refund_failed` rows from the retired add-on
may remain until manually resolved.

**Mitigate:**
- `needs_manual_resolution`: find the session in Stripe → if the vendor should get
  a page, provision manually (admin comp-provision with their slug/email, then
  attach the subscription id), or refund the session if not deliverable.
- Historical `refund_failed`: `metadata_json` holds the `payment_intent` — refund it in the
  Stripe dashboard (Payments → payment → Refund).
- Then mark the row resolved so ops-watch stops nagging:
  `wrangler d1 execute qr_db --remote --command "UPDATE paid_unfulfilled SET resolved_at=strftime('%s','now')*1000 WHERE stripe_session_id='cs_...';"`

**Note (GDPR):** erasure REDACTS these rows (nulls email/metadata) rather than
deleting them — they double as financial records (Art.17(3)(b) legal-obligation
basis). Don't delete them by hand.

## 6. Card-testing / dispute spike

**Detect:** burst of small failed/succeeded charges from strangers in Stripe
(Payments), or dispute emails. Card testers validate stolen cards on any public
checkout; each dispute costs ~$15 in fees even when won.

**Mitigate:** Stripe Dashboard → Radar → tighten rules (block elevated-risk,
require 3DS); refund obvious test charges immediately (a refund before a dispute
avoids the fee). If it continues, temporarily require the builder flow's checkout
to be link-shared only (pause marketing URLs) until the wave passes.

**Prevent:** Radar enabled (the private launch checklist Phase 0.2) + card-only payment methods
(already the case) + no guest "donation-style" endpoints (none exist).

## 7. Compromised operator account or leaked secret

**Detect:** GitHub security alert, unexpected Stripe API activity (Developers →
Logs), Cloudflare audit log entries you don't recognize, ops-watch/cron alerts
you didn't expect.

**Mitigate — in this order:**
1. Stripe: Developers → API keys → **roll the secret key** (old key dies
   instantly), then `wrangler secret put STRIPE_SECRET_KEY` + redeploy.
2. Rotate the other Worker secrets the same way (`SESSION_HMAC_SECRET` rotation
   logs every vendor out — acceptable; `ADMIN_SECRET`, `CRON_SECRET` — update the
   GitHub Actions secret to match, see §runbook item on cron 401s).
3. Reset the compromised dashboard password + re-enroll passkeys; sign out all
   sessions.
4. Check Stripe → Payments for refunds/payouts you didn't make; dispute with
   Stripe support if any.

**Prevent:** the private launch checklist Phase 0 (passkeys, Radar, push protection).

## 8. Abuse spike (scan flood / hostile traffic)

**Detect:** `scan_events` growth way out of profile (aggregate cron slow), Worker
CPU/requests spike in Cloudflare analytics.

**Mitigate:** Cloudflare Dashboard → the zone → Security → create a rate-limiting
rule on `stallco.de/*` (or block the offending ASN/country). Booth pages are static
KV reads and absorb load well; the DB write per scan is the pressure point.

**Diagnose:** `SELECT page_id, COUNT(*) FROM scan_events WHERE scanned_at > <1h ago>
GROUP BY page_id ORDER BY 2 DESC LIMIT 5;` — one hot page = targeted; all pages = crawler.

## 9. DDoS / volumetric attack

**Detect:** site goes slow/unresponsive, Cloudflare Dashboard shows spike in requests
/ challenges, or you notice sustained 4xx/5xx in Worker logs.

**Mitigate — stop the bleed instantly:**
1. Cloudflare Dashboard → zone (`stallco.de`) → Security → **Under
   Attack Mode** (toggle ON). This adds a JavaScript challenge to every visitor —
   bots fail, humans pass instantly. L7 floods die within seconds.
2. If that doesn't break the attack, activate rate-limiting rules:
   - Zone → Rate limiting → Create → match all requests → **1 request/min per IP**
   (draconian, but your real traffic is ~100 requests/mo per vendor, so every vendor
   remains unblocked; crawlers die).
3. **Billing circuit-breaker:** Cloudflare Account → Notifications → Billing alerts
   set to **$10/month max** (StallCode self-funded ceiling). An attack that would
   exceed this is automatically caught by your cap.

**Diagnose (after Under Attack Mode activates):**
- Cloudflare Dashboard → Analytics → check the _bots-blocked_ count (confirm the
  attack is being filtered).
- Workers Logs (`wrangler tail --env production`) — look for a single IP hitting
  thousands of requests, or a CIDR ASN.
- If the attack persists: Cloudflare Security → WAF → create a rule blocking the
  offending IP/ASN or geo-region (rare; Under Attack + rate-limit usually ends it).

**Key guarantees (why you're safe on $5 Workers):**
- Cloudflare absorbs volumetric DDoS at the edge before your Worker sees a byte —
  unmetered, all plans, automatic.
- Attack traffic that reaches your Worker: linear per-request pricing ($0.30/million).
  A billion junk requests ≈ $300; millions more and Cloudflare's own mitigation
  kicks in.
- Comparison: free plan's 100k-request/day ceiling means one script kiddie's
  afternoon = site down until UTC midnight. Paid plan: same kiddie costs you a coffee.
- All Cloudflare rules (Under Attack, rate-limiting, WAF) activate instantly —
  no deploy needed.

**Test it (peacetime):** Under Attack Mode toggle and _do not_ check the box to
exempt yourself — verify the challenge works on your own traffic. Turn it off after.

### Error decoder (learned the hard way, 2026-07-06)

- **Error 1102 "Worker exceeded resource limits"** = ONE request blew the CPU
  ceiling — not a traffic quota. On the free plan the ceiling is 10ms/request;
  the QR pipeline (decode-QA + pixel render) sat right on it and coin-flipped
  503s at a few hundred requests/day (0.4% of any quota). Fix was the Workers
  Paid plan (30s CPU) + edge-caching the deterministic QR bytes.
- **Error 1027** = the free plan's 100k requests/day cap. Different beast; paid
  plan has no daily cap.
- Check real volume before assuming an attack:
  Workers GraphQL `workersInvocationsAdaptive` by date/status — `exceededResources`
  status isolates CPU deaths from traffic.

### Standing posture (owner-set)

- **Budget ceiling: $10/month Cloudflare, hard** (self-funded). Current spend:
  Workers Paid $5 + R2 free tier ≈ $5. Billing alert at $10: Account →
  Notifications → Billing. Anything that would exceed the ceiling is an
  incident, not a purchase.
- **Bot Fight Mode: ON for both zones** (Security → Bots → toggle; dashboard-only,
  the API token can't set it). Safe for the money path: Stripe's webhook crawlers
  are on Cloudflare's verified-bots list, which Bot Fight Mode exempts. Caveat:
  it may challenge curl-based smoke tests — if `scripts/smoke-prod.sh` starts
  failing with challenge pages, this is why.
- Workers plan must stay **Paid**: the free tier's 10ms CPU cannot render a 6"
  QR reliably, and its 100k/day cap turns one hostile afternoon into a day-long
  outage of the money path.

## 10. Erasure request (GDPR Art.17 / CCPA)

**Do:** `curl -X POST https://stallco.de/api/admin/delete-user -H "authorization: Bearer $ADMIN_SECRET" -H "content-type: application/json" -d '{"email":"<their email>"}'`

It works for an account holder and for a one-shot buyer with no account. It
deletes uploaded logos first, then cancels subscriptions, deletes the account's
rows, redacts `paid_unfulfilled` and `one_shot_purchases` (financial records:
PII removed, payment skeleton kept), and finally removes the cached pages.

- **Before running:** check Stripe for a checkout from that email in the last
  three days. If there is one, wait until it is three days old. Stripe retries
  `checkout.session.completed` for about that long, and a booth webhook that
  arrives after the erasure would create the account again (#228).
- **A 5xx:** run it again. Logos are deleted before any row, so a storage
  failure leaves the rows in place and the retry picks up where it stopped.
- **`failedSubscriptionCancels` in the response:** cancel those in the Stripe
  dashboard by hand; the local erasure already completed.
- **`failedCachePurges` in the response:** those cached pages are still public.
  Remove each with `npx wrangler kv key delete --binding KV --remote "<key>"`.
- A one-shot buyer's paid download link stops working (404) once erased.
