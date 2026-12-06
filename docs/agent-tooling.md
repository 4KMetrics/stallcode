# StallCode — agent context

StallCode sells market-stall vendors a hosted link page at `stallco.de/<slug>` +
printable QR ($4.99/mo, $50/yr) and one-shot static QRs ($2.99). Operator:
**4KM LLC** (Colorado). Canonical app/dashboard/builder/booth origin:
`stallco.de`. This file is the context that coding agents (and humans) read
first when working in this repo.

## Stack

One Cloudflare Worker (`stallcode`): Astro 7 + `@astrojs/cloudflare`, custom
entry `src/worker.ts` (Astro fetch + native cron `scheduled()`). D1 = source of
truth, KV = booth-page cache, R2 = encrypted backups. Stripe subscriptions +
one-time. Resend email. Telemetry: `emit()` → Grafana Loki (curated, PII-redacted
at the chokepoint). Workers Logs are off (2026-12-06, cost); use `wrangler tail`
for live output.

Living architecture reference:
[`docs/audits/code-system-workflow-diagram/index.html`](audits/code-system-workflow-diagram/index.html).
Read it before system design, refactoring, observability work, or a cross-workflow
change. Any PR that changes an entry point, function-call sequence, storage
ownership, provider boundary, cron dispatch, telemetry path, or backup path must
update the map in the same PR and advance its verified-code reference.

Domain decision and operational migration:
[`docs/adr/2026-08-02-single-canonical-domain.md`](adr/2026-08-02-single-canonical-domain.md). Generated
customer URLs use `PUBLIC_SITE_URL`; do not reintroduce a separate app base URL.

## Commands

```bash
npm ci                      # fresh checkout/worktree (node_modules not shared)
npx astro check             # typecheck — 0 errors required
npx vitest run              # full suite — 0 failures required (see gotcha #4)
npm run build               # astro build → dist/server/
npm run migrate:remote      # apply D1 migrations to prod (before deploy when new)
npx wrangler deploy --config dist/server/wrangler.json   # deploy prod
npm run e2e                 # Playwright (build + migrate:local first; CI mirrors this)
bash scripts/smoke-prod.sh  # prod smoke
```

## Tool access (what an agent can reach from this machine)

| Tool                                  | Auth                                          | Use for                                                                                                                              | Gotchas                                                                                                                                              |
| ------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wrangler`                            | OAuth (logged in)                             | deploys, worker secrets list, D1 migrate, R2, `wrangler tail`                                                                        | plaintext vars: ONLY in `wrangler.toml [vars]` — deploys wipe dashboard-added ones. Secrets: dashboard or real terminal, never session-bash heredocs |
| `stripe` CLI                          | paired to the operator's Stripe account      | events, sessions, promos, portal, webhook deliveries                                                                                 | **defaults to TEST mode — always pass `--live`**. Key expires ~2026-10-04 (90d); re-pair with `stripe login`                                         |
| `gh` CLI                              | logged in                                     | PRs, merges, Actions, repo secrets, `workflow run d1-backup.yml`                                                                     | self-merges are classifier-gated: get explicit owner authorization per merge train                                                                   |
| Cloudflare API (MCP `cloudflare-api`) | account-scoped token                          | zone lookups, worker settings/bindings audit                                                                                         | no RUM/Web-Analytics scope                                                                                                                           |
| Grafana Cloud                         | worker pushes via Loki secrets                | —                                                                                                                                    | **write-only from here**; reading dashboards/Explore is owner-side                                                                                   |
| Resend                                | `RESEND_API_KEY` worker secret                | transactional email (claim, lifecycle, one-shot delivery)                                                                            | sender identity `EMAIL_FROM` = hello@stallco.de; support surface = **contact@stallco.de**                                                            |
| Plugins                               | —                                             | `cloudflare:*` skills (docs-fresh Workers guidance), `stripe:*` skills (test cards, errors, best practices), context7 (library docs) | prefer these over training-data guesses for CF/Stripe specifics                                                                                      |

Backups (hosted service): a weekly GitHub Action dumps D1, encrypts it with
`age`, and stores it in R2. The workflow lives in the operator's private repo
and is not part of this one. The public key is a repo secret; **the private key
is held offline by the operator** — without it, snapshots are undecryptable.

## Landmines (each cost real debugging time)

1. **Never create `src/middleware.ts`.** Any Astro middleware under the custom
   worker entry makes component pages render `[object Object]` (endpoints fine).
   Cross-cutting security headers live in `src/worker.ts` fetch.
2. **`import.meta.env.PUBLIC_*` is build-time-inlined.** Runtime config reads go
   through `cloudflare:workers` `env` — a dashboard-set var never reaches
   `import.meta.env`.
3. **Migrations:** sequential files in `migrations/`; check the current max
   before numbering (at 0017 as of 2026-07-06). Parallel agents must be assigned
   numbers explicitly.
4. **vitest noise:** ~24 "miniflare WebSocket teardown" errors at the end of a
   full run are a benign flake — judge by the test-failure count. Stale
   `.claude/worktrees/**` pollute test discovery from repo root; `git worktree
remove --force` them.
5. **Booth pages (`src/lib/render.ts`) ship CSP `script-src 'none'`.** No client
   JS there ever; `esc()` every interpolation; hrefs only from server-validated
   values (payment blocks store handles, not URLs, for this reason).
6. **Stacked PRs + squash-merge = phantom conflicts.** After the base squashes,
   rebase the stacked branch: `git rebase --onto origin/main <old-base-tip>`.
7. **gitleaks scans full history** — a public token needs `# gitleaks:allow` in
   the commit that introduces it, not a follow-up.
8. Sessions: `__Host-session` cookie, HMAC, split epochs (`session_epoch` =
   logout-everywhere; `provisional_epoch` = evicts post-checkout sessions only).
   Claim GET is deliberately inert (scanner prefetch); POST consumes.

## Process rules (owner-set)

- **TDD is mandatory** for behavior changes: failing test first, red on the
  assertion, then green. Config/copy-only changes are exempt but get executed
  live checks.
- Nothing merges without green CI; nothing closes without an executed test.
- Branch + PR for everything; never commit to main. Squash-merge.
- Owner reviews product-facing PRs (copy, pricing, UX placement) before merge —
  batch the asks, one decision list, never drip-feed.
- Docs live in this repo (`docs/`): code-system-workflow-diagram (living
  architecture map), security, telemetry-design, runbook, grafana/, adr/.
