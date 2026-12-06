# Security Posture

**Last updated:** July 6, 2026  
**Status:** APPROVE (security council review, confidence 0.86)

## Defense Layers

### Transport & Authority
- **TLS everywhere** — Cloudflare auto-renews certs; HSTS locks upgrade path
- **CSRF** — `SameSite=Lax` session cookie
- **Session signing** — HMAC-256 + constant-time compare + `HttpOnly; Secure` cookies

### Supply chain & CI
- **gitleaks** scans full git history on every PR (secrets job) — a hex token can't merge without an explicit `# gitleaks:allow` vouch
- **GitHub push protection** enabled; `npm audit` was clean at the July 2026 review (re-run it; advisories accumulate)
- **Resource limits** — QR rendering is CPU-heavy: on the Workers Free plan's 10ms CPU ceiling, large renders can fail with Error 1102 (decoder in `runbook.md` §9); Workers Paid removes that ceiling, and the commented-out `[limits]` block in `wrangler.toml` caps per-invocation CPU at 10s there (Free rejects the setting)

### Application
- **SQL injection** — all D1 queries parameterized (`.bind()`)
- **XSS** — output context-encoded + `script-src 'none'` on booth pages + full CSP on app + `X-Frame-Options: SAMEORIGIN` with `frame-ancestors 'self'`
- **SSRF** — URLs built from server-controlled values + scheme allowlist (`http(s)` only)
- **Authorization** — every authenticated route scoped by `session.userId` (no IDOR)

### Data
- **PII** — emails scrubbed from all telemetry before transmission; never in Cloudflare logs
- **Secrets** — never committed (`.dev.vars` + `dist/` gitignored); production secrets via wrangler-secret model
- **At-rest encryption** — backups encrypted with `age` public-key crypto; private key held offline by the operator

### Bot & DDoS Defense
- **Cloudflare automatic edge mitigation** — volumetric & most L7 attacks filtered before reaching the worker (unmetered, all plans)
- **Bot Fight Mode** ✅ — enabled on the canonical `stallco.de` zone (verified
  2026-07-06); fingerprints malicious automation by behavior, not user-agents;
  legitimate traffic passes (curl, real browsers, monitoring tools)
- **AI Labyrinth** ✅ — enabled (2026-07-06); traps non-compliant crawlers that ignore `robots.txt`; respects authorized AI bots reading `llms.txt` and `llms-full.txt`
- **Rate limits** — sign-in code sends (3/15m per email), publish (10/h per IP), and the render routes; counted atomically in D1 so parallel requests cannot exceed a cap, with keys hashed so the counter table holds no IPs or addresses
- **Sign-in codes** — every guess is counted on the live code; five guesses kill it and the next request mints a new one
- **Under Attack Mode** — break-glass toggle in Cloudflare dashboard; one-click challenge page for sustained L7 floods

### Financial
- **Card numbers** — zero touch by us; Stripe-hosted checkout, PCI-DSS on them
- **Webhooks** — signature-verified via `constructEventAsync`; bad signatures silently logged, never trusted
- **Idempotency** — UNIQUE constraints on payment_intent/session_id; repeating a webhook is safe

## Known Residual Risks

**Account takeover via email** — low stakes but inherent to email auth. Mitigation: vendor owns their email 2FA.

**Malware on user's device** — out of scope. Mitigations in place: 30-day cookie expiry, "logout everywhere" epoch lever, `__Host-` cookie prefix (can't be planted via subdomain).

**Your own accounts** (Stripe, Cloudflare, GitHub, email) — the real risk. Mitigation: **2FA on all four** is the highest-value action you can take.

## Audit Trail

- **Code audit (#89):** security council review, APPROVE verdict
- **Live audit (#89):** TLS valid (notAfter Oct 2 2026), security headers live, bot mitigation active
- **Telemetry audit (#104):** PII redaction verified in prod
- **Cookie hardening (#107):** `__Host-` prefix prevents subdomain planting

## Compliance & Disclosures

- **ToS, Privacy, Acceptable Use** — live at `/terms`, `/privacy`, `/acceptable-use`
- **Report abuse** — "Report this page" link on all booth pages → `contact@stallco.de`
- **Data processing** — Grafana Loki (write-only logs, free tier, EU residency available if needed)
- **No tracking** — Web Analytics is cookieless; booth pages set zero cookies
- **No banner needed** — cookies are strictly necessary (auth, CSRF); no consent banner required
