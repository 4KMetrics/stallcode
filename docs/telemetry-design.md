# Telemetry design — Grafana Cloud (observability-performance seat)

**System:** StallCode (`stallcode`) — one Cloudflare Worker (Astro 7), D1 + KV, Stripe webhooks, Resend email, GitHub Actions crons. **Free Workers tier.** Solo operator with a day job.
**Scope of this doc:** *how* the system is made observable and debugged — signal production, transport, cardinality, dashboards, alert-channel mechanics. *What to page on* (SLO/error-budget policy) is `sre-reliability`'s seat; I flag where they own the call.
**Doctrine stance:** wide events over metrics sprawl; every panel answers a runbook question; cardinality is a budget, not a vibe; and **an error your telemetry cannot see is the bug**.

---

## 0. The finding that motivates everything

The original design targeted two money-adjacent failure classes that lacked a durable, queryable trace:

| Site | Code | Consequence today |
|---|---|---|
| Scan write | `src/pages/[slug].ts:12` — `.run().catch(() => {})` | Every D1 scan-insert failure is invisible. If D1 write starts erroring under load, you learn it when the monthly retention email undercounts — days later. |
| Email sends | `email.ts` via `console.error` at `scan-report.ts:42`, `renewals.ts:39,50`, `stripe.ts:98` | Claim / renewal / report email failures vanish with the isolate. A user who paid and never got their claim link is silent. |

`console.error` in a Worker vanishes with the isolate. The implementation turns these failures into queryable events without adding a metrics pipeline.

---

## 1. Signal inventory — what matters vs. vanity

### Signals that matter (all money-path or liveness)

| Signal | Source | Runbook question it answers |
|---|---|---|
| **Webhook outcome** (`provisioned` / `replay` / `paid_unfulfilled` / `bad_signature` / `invoice_unmatched`) | `stripe.ts` | "Did a payment succeed but provisioning fail?" |
| **paid_unfulfilled outstanding count** | `ops-watch.ts` already computes it | "Is anyone owed a product right now?" — the single most important number. |
| **Cron run outcome + duration**, per job | `[job].ts:25` — one chokepoint wraps all 6 | "Did lifecycle/renewals/cleanup/aggregate actually run, and how long?" |
| **Cron *staleness*** (time since last OK) | derived from cron events | "Did GitHub's scheduler silently stop firing?" — **nothing catches this today** (see §5). |
| **Email send failure** (by kind) | the `console.error` sites | "Did a claim/renewal/report email fail to send?" |
| **Scan-write error rate** | `[slug].ts` swallowed `.catch` | "Is the D1 write path on the hot scan endpoint saturating/erroring?" |
| **Worker RED** (invocations, error %, CPU p99, subrequests) | Cloudflare GraphQL Analytics API — zero code | "Is the Worker itself up, erroring, or hitting the CPU limit before my code even runs?" |

### Vanity signals to skip (say no explicitly)

- **Per-scan success events** into Grafana — high volume, zero incident value; the aggregate already lives in D1 (`scan_aggregates`). Log scan *failures* only.
- **Request-count vanity panels**, geo maps, "total scans all time" — Cloudflare Web Analytics beacon already covers the marketing funnel; don't rebuild it in Grafana.
- **Per-endpoint latency histograms for the whole app** — you have one Worker and one operator. Instrument the *money path*, not all 17 API routes. Add others when one actually hurts.
- **Metrics for things you can count from logs** — see §2: at this volume, don't stand up a metrics pipeline at all.

---

## 2. Transport options — compared under real constraints

The doctrinal move for a company of one is **one wide, structured event per money-path unit of work**, unsampled, shipped somewhere queryable — and *derive* every rate/percentile/count from those events. No metrics agent, no counter state to maintain in a stateless Worker, no cardinality bombs.

| Option | What it sees | What it CANNOT see | CPU / cost | Free-tier verdict |
|---|---|---|---|---|
| **(a) Cloudflare GraphQL Analytics API** as a Grafana data source | Worker RED: invocations, errors, CPU time, subrequests, status codes | **Nothing about your business** — no outcome, no vendor, no `paid_unfulfilled`. Aggregated only, no per-request. ~24–72h retention on free. | Zero code, zero CPU (polled server-side) | **Keep as free complement.** It's the only thing that sees requests that die *before* your handler runs (edge 5xx, CPU-limit kills, 522). |
| **(b) otel-cf-workers → OTLP → Grafana Tempo/Prometheus** | Full traces + metrics, vendor-neutral | — | Adds a dep + init cost per invocation; **metrics = cardinality footgun** (one careless label per vendor bombs the series budget); waitUntil export works but adds subrequests | **Overkill now.** The payoff of tracing is *cross-service correlation* and you have one service. **This is the upgrade path** when a second service (or a queue) appears. Not day one. |
| **(c) Workers Logs / Logpush** | Structured logs | Workers Logs (dashboard) = eyeball only, ~3-day retention, no Grafana pipe. **Logpush → Grafana requires Workers *Paid*.** | — | **Blocked by free tier.** Revisit if/when you go paid; until then it violates the constraint. |
| **(d) Wide event → Analytics Engine / D1 + scheduled export** | Cheap high-volume writes | **AE auto-samples at volume — it can silently DROP the one `paid_unfulfilled` event you need.** D1 route puts observability write-load on your *money* database (data-dba would veto). Export is clunky. | AE `writeDataPoint` is the cheapest write (no subrequest), but sampling is the killer | **Reject for money path** (sampling drops rare events). AE is *fine for scan-rate aggregates* (high volume, sampling OK) if you ever want them — but D1 already has those. |

### Recommendation

- **Primary — direct Loki push of a wide event.** This is option (d)'s *philosophy* (one wide event per unit of work) shipped to **Grafana Cloud Loki** instead of AE/D1: **unsampled**, bounded labels, high-cardinality context in the JSON body. One helper, `fetch()` in `ctx.waitUntil()`, best-effort. No SDK, no metrics, no new npm dep beyond nothing (native fetch). Every rate/percentile/count is a LogQL query in Grafana.
  - **What it cannot see:** requests that never reach your handler (edge errors, CPU-limit kills). That's exactly what (a) covers — hence the pairing.
  - **Money stays authoritative in D1.** `paid_unfulfilled` remains the source of truth for "who's owed"; Loki is the *observability view*, never the ledger. If a Loki push is lost in a dying isolate, no money fact is lost.
- **Complement — Cloudflare GraphQL data source (a).** Zero code, sees the edge/Worker layer Loki can't.
- **Explicitly deferred:** OTel (b) until a second service exists; Logpush (c) until paid.

**Sampling policy:** none. Money-path + cron + failure events are rare (see §3) — log every one. The only high-volume stream (scan successes) we don't ship at all. This satisfies "keep the rare failing requests" by construction.

---

## 3. Cardinality & cost budget

### Loki label set (the budget that matters)

**Labels — bounded, tiny.** These define the number of streams:

| Label | Values | Count |
|---|---|---|
| `service` | `stallcode` | 1 |
| `env` | `prod` | 1 |
| `event_type` | `webhook` / `cron` / `email` / `purchase` / `refund` / `scan_error` / `checkout_error` | ~7 |
| `outcome` | Bounded enums such as `ok` / `provisioned` / `replay` / `paid_unfulfilled` / `failed` / `bad_signature` / `one_shot` | ~15 |

**Max streams ≈ 1 × 1 × 7 × 15 = 105.** Effectively free.

**Everything high-cardinality goes in the JSON log *body*, never a label:** `stripe_session_id`, `customer_email`, `page_id`, `slug`, `payment_intent`, `user_id`, `job` name, `duration_ms`, `unresolved_count`, error message. You slice on these with LogQL filters *after the fact* — which is the whole point (answer tomorrow's unanticipated question without reinstrumenting). Putting `page_id` or `email` in a **label** is the cardinality bomb; in the **line** it's free and fully queryable.

### Volume at 0 / 100 / 1,000 vendors

Money-path + cron + failure events only. Rough monthly counts:

| Source | 0 vendors | 100 vendors | 1,000 vendors |
|---|---|---|---|
| Webhook events (signups, invoice.paid, churn) | ~0 | ~150 | ~1,500 |
| Cron runs (24 hourly + ~90 daily + 1 monthly ≈ 30/day) | ~900 | ~900 | ~900 |
| Email failures + one-shot refunds (exceptional) | ~0 | tens | low hundreds |
| Scan *errors* (only if D1 misbehaves) | ~0 | ~0 | ~0 in steady state |
| **Total events/month** | **~900** | **~1,200** | **~3,000** |
| **@ ~500 B/event** | ~0.5 MB | ~0.6 MB | ~1.5 MB |

**Grafana Cloud free tier (verify current numbers in your stack; typical 2026 figures):** ~10k active metrics series, **~50 GB logs/month**, ~50 GB traces/month, ~14-day retention, Grafana-managed alerting + email contact points included.

**Headroom:** 1.5 MB / 50 GB = **0.003% of the logs budget at 1,000 vendors.** Metrics series used: **0** (we derive from logs). Traces: 0. You are three-plus orders of magnitude under every limit. The budget is not a concern; the *discipline* (labels tiny, context in the body) is what keeps it that way as you grow.

---

## 4. The ONE launch dashboard

One dashboard the founder opens with morning coffee. **Money-path health top-to-bottom; traffic last.** Every panel names a runbook question. Queries are conceptual (LogQL / GraphQL).

| # | Panel | Type | Query (concept) | Runbook question |
|---|---|---|---|---|
| 1 | **Owed right now** | Stat, red if > 0 | last value of `unresolved_count` from `{event_type="cron"} \|= "ops-watch"` | "Is anyone owed a product or refund?" — the number that matters most. |
| 2 | **Webhook outcomes** | Time series, stacked by `outcome` | `sum by (outcome) (count_over_time({event_type="webhook"}[1h]))` | "Are payments provisioning, or piling into paid_unfulfilled?" |
| 3 | **Webhook latency p95/p99** | Time series | `quantile_over_time(0.99, {event_type="webhook"} \| json \| unwrap duration_ms [5m])` | "Is the Stripe handler slow enough to risk retries?" — **percentiles, not average.** |
| 4 | **Cron freshness** (per job) | Table / stat-per-row, red if stale | time since last `{event_type="cron", outcome="ok"} \| json job="lifecycle"` … per job vs. expected interval | "Did each job actually run on schedule?" — catches the scheduler going dark (§5). |
| 5 | **Email failures** | Time series by `kind` | `sum by (kind) (count_over_time({event_type="email", outcome="failed"}[1h]))` | "Did a claim/renewal/report email fail?" — **today these are invisible.** |
| 6 | **One-shot refunds** | Time series | `count_over_time({event_type="refund", outcome="one_shot"}[24h])` | "How many paid one-shot downloads were revoked after refund?" |
| 7 | **Scan-write errors** | Time series | `count_over_time({event_type="scan_error"}[5m])` | "Is the D1 write on the hot scan path saturating?" — USE/saturation on the busiest endpoint. |
| 8 | **Worker health (RED)** | Time series, GraphQL data source | invocations/s, error %, **CPU p99 ms**, subrequests | "Is the Worker up, erroring, or near the CPU limit *before my code runs*?" — the layer logs can't see. |
| 9 | **Traffic** (de-prioritized) | Time series, small, bottom | scan request rate from GraphQL / Web Analytics | Context only. Explicitly last — not a health signal. |

Panels 1–7 come from Loki (your events). Panel 8 from the GraphQL data source. Panel 9 is deliberately small and last — resist the urge to grow it.

---

## 5. Alerting split — one pager policy for one operator

**Rule: never two channels for one condition.** A solo operator with a day job gets paged once or not at all. `sre-reliability` owns *thresholds and burn-rate*; I own *which channel fires and that we don't duplicate*.

### Stays exactly where it is (do NOT duplicate into Grafana)

| Condition | Current channel | Why it stays |
|---|---|---|
| `paid_unfulfilled` unresolved rows exist | **ops-watch daily email** (`ops-watch.ts`) | Already idempotent, re-alerts until resolved, and works *even if the Grafana pipeline is down*. It's the money safety-net; a second Grafana alert on the same condition = double page. Grafana **panel 1 shows it; Grafana does not alert on it.** |
| A cron run *ran and failed* | **telemetry `outcome:"failed"` + Cloudflare dashboard** (Workers → Cron Triggers) | Scheduling is now native CF Cron Triggers (`src/worker.ts`), not GitHub Actions; the retired gh-issue alert is replaced by the failed-event trail and the CF run history. |

### Moves INTO Grafana (things nothing alerts on today — the real gaps)

| New alert | Rule (concept) | Why Grafana, not the existing channels |
|---|---|---|
| **Cron staleness** | No `{event_type="cron", outcome="ok", job=X}` in `interval + margin` → email | **The gh-issue alert cannot catch a run that never happened** (disabled workflow, GitHub scheduler drift, account issue). This is the single most valuable new alert. |
| **Email failure spike** | `count(email failed) > N in 1h` → email | These are `console.error` today — nothing alerts, nothing even *sees* them. |

**Contact point:** the same operator inbox, one Grafana email contact point. **Keep Grafana alert rules ≤ 2.** Do *not* add a near-real-time `paid_unfulfilled` Grafana alert — the daily ops-watch email is the accepted latency for a company of one; adding a faster duplicate is a second pager for the same fact. If you later decide <24h detection matters, *move* it to Grafana and *drop* it from ops-watch — never run both. (That trade is `sre-reliability`'s call; I'm flagging the mechanics.)

---

## 6. Implementation plan — smallest diff

| Step | Change | Files | Freeze status |
|---|---|---|---|
| 1 | **`emit()` helper** — builds a JSON line, `fetch()` to Loki push API in `ctx.waitUntil()`, `.catch(()=>{})` so a telemetry failure can *never* throw into the money path. Labels fixed `{service,env,event_type,outcome}`; everything else in the body. ~30 lines. | new `src/lib/telemetry.ts` | **Exempt** — pure additive, best-effort |
| 2 | **Wire cron** — wrap `job(env, now)` in `[job].ts:25` with `try/finally` timing, emit one `event_type=cron` event per run (covers all 6 jobs in one place). | `src/pages/api/cron/[job].ts` | **Exempt** |
| 3 | **Wire webhook** — emit `event_type=webhook` with `outcome`, `duration_ms`, `stripe_session_id` after each branch in `stripe.ts`. | `src/pages/api/webhooks/stripe.ts` | **Exempt** |
| 4 | **Un-swallow the two blind spots** — scan `.catch` → `emit(scan_error)`; email `catch` blocks → `emit(email failed, kind)`. | `[slug].ts`, email call sites | **Exempt** (adds visibility only; still swallows the throw) |
| 5 | **ops-watch emits count** — add `unresolved_count` to an emitted cron event; it already computes it. | `ops-watch.ts` | **Exempt** |
| 6 | **Secrets** — `wrangler secret put GRAFANA_LOKI_URL / GRAFANA_LOKI_USER / GRAFANA_LOKI_TOKEN`. | wrangler | Exempt |
| 7 | **Grafana clickops** — add Loki data source (built-in) + Cloudflare GraphQL data source (plugin), import one dashboard JSON, create 2 alert rules. No code. | — | Exempt |

**Founder-review-hours:** ~**1h** to review the diff (one helper + ~8 tiny call sites, all mechanical) + ~**1–2h** one-time Grafana clickops (data sources, dashboard, 2 alerts). Call it **2–3h total**, one-time.

### Build-freeze exemption boundary (the teeth)

- **Exempt (ship anytime):** everything above — it only *adds* observability, and every emit is in `waitUntil` / best-effort so a Loki outage cannot break a checkout, a webhook 200, or a cron run.
- **GATED (needs a decision, not in this diff):**
  - Any emit that adds a **blocking `await` before the webhook returns 200** to Stripe — must stay in `waitUntil`. Blocking on Loki would risk Stripe retries. Hard line.
  - **Logpush / going Workers Paid** — costs money; a business decision, explicitly out of scope here.
  - **Making Loki authoritative for money** — never. D1 `paid_unfulfilled` stays the ledger.

### Cost of the instrumentation itself (mechanical sympathy)

Per money-path request: one `JSON.stringify` of a ~500 B object (microseconds) + one `fetch` subrequest, **both in `waitUntil` → zero added client-visible latency** (it runs after the response is sent). Subrequests count toward the free-tier 50/request and 100k requests/day — negligible at this volume. No batching needed; batching is the upgrade path only if scan-error volume ever explodes (which is itself an incident signal). CPU stays well under the free-tier budget.

---

## Executive summary

1. **The original implementation target was two blind error classes** — scan-write and email-send failures that vanished with the isolate.
2. **Primary transport: one unsampled wide event per money-path unit of work, pushed to Grafana Loki** via a best-effort `fetch` in `waitUntil` — no OTel, no metrics agent, no new dependency; derive every count/percentile in LogQL.
3. **Cardinality is a hard budget:** ~105 Loki streams (4 tiny labels), all high-cardinality context in the JSON body; ~1.5 MB/month at 1,000 vendors = 0.003% of the free-tier logs allowance.
4. **One dashboard, money-first** (owed-now → webhook outcomes → cron freshness → email/scan failures and one-shot refunds → Worker RED → traffic last), plus the free Cloudflare GraphQL data source for the edge layer Loki can't see.
5. **Alerting adds exactly two Grafana rules — cron *staleness* and email-failure spike — the gaps nothing covers today; `paid_unfulfilled` and workflow-failure alerts stay on their existing channels. One inbox, no duplicate pagers.** Total build: ~2–3 one-time hours, fully build-freeze-exempt.
