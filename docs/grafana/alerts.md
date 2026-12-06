# StallCode — Grafana alert rules

Two alerts, wired as **Grafana-managed alert rules** over the Loki datasource
`grafanacloud-fourkm-logs`. Both use the fixed label set from
`src/lib/telemetry.ts` — `{service="stallcode", env="prod", event_type, outcome}` —
so the queries are label-only (fast, no `| json` needed).

The outcome vocabulary below is verified against the real `emit()` call sites, not
guessed: `paid_unfulfilled` means a subscription was charged but its page was not
provisioned. `checkout_error` (outcome `failed`) means a customer could not even
start checkout — a lost sale.

---

## ALERT 1 — "money path bleeding"

Any webhook that left money stuck, or any checkout that never started, in the last
30 minutes. One is enough to page — this is real money.

**LogQL (instant / range 30m):**

```logql
sum(count_over_time({service="stallcode", env="prod", event_type=~"webhook|checkout_error", outcome=~"paid_unfulfilled|failed"}[30m]))
```

Single stream selector on purpose — `sum(A) + sum(B)` returns an *empty* vector when
one side has no logs (Loki vector-math gotcha), which would silently break the alert.
The regex pair matches only combinations that actually emit: webhook +
`paid_unfulfilled` and checkout_error + `failed`.

**Threshold:** `> 0`
**Evaluate:** every `1m`, **for** `0m` (fire on the first breach — do not wait out a
pending period while money is stuck).

**Click-path (Grafana Cloud → Alerting):**

1. **Alerting → Alert rules → New alert rule**.
2. Name: `money path bleeding`.
3. Query **A**: datasource `grafanacloud-fourkm-logs`, **Code** mode, paste the LogQL
   above. Set the query **type = Range**, time range **now-30m → now**.
4. Expression **B** = **Reduce**, function **Last**, input **A**.
5. Expression **C** = **Threshold**, input **B**, `IS ABOVE 0`. Make **C** the alert
   condition.
6. **Evaluation:** folder `StallCode`, evaluation group `money`, interval **1m**,
   pending period **0m**.
7. **Configure no data and error handling:** *Alert state if no data* = **Normal**
   (no bad events = healthy), *Alert state if execution error* = **Alerting**.
8. Attach the contact point from "wire the notification email" below. Save.

---

## ALERT 2 — "cron dead"

The scheduler stopped. The `cleanup` job runs **hourly** (`0 * * * *`), so two hours
of total silence on the `cron` event means Cloudflare Cron Triggers are not firing —
renewals, scan reports and orphan-watch are all dead with it.

**LogQL (instant):**

```logql
absent_over_time({service="stallcode", env="prod", event_type="cron"}[2h])
```

`absent_over_time` returns the scalar **1** precisely when *no* `cron` log arrived in
the window, and an empty vector when the heartbeat is healthy — the inverse of a
count, which is exactly what "detect silence" wants.

**Threshold:** `>= 1`
**Evaluate:** every `10m`, **for** `0m`.

**Click-path (Grafana Cloud → Alerting):**

1. **Alerting → Alert rules → New alert rule**. Name: `cron dead`.
2. Query **A**: `grafanacloud-fourkm-logs`, **Code** mode, paste the LogQL above,
   type **Instant**.
3. Expression **B** = **Reduce**, function **Last**, input **A**.
4. Expression **C** = **Threshold**, input **B**, `IS ABOVE OR EQUAL 1`. Set **C** as
   the condition.
5. **Evaluation:** folder `StallCode`, group `ops`, interval **10m**, pending **0m**.
6. **Configure no data and error handling:** *Alert state if no data* = **Normal**.
   (When cron is healthy `absent_over_time` yields no series → NoData → must NOT fire.
   The firing case synthesises a `1`, so it is a real value, not NoData.)
7. Attach the same contact point. Save.

---

## Wire the notification email (once, shared by both alerts)

1. **Alerting → Contact points → Add contact point** → integration **Email**, put the
   on-call address (e.g. `alerts@…`) in **Addresses**, **Test**, **Save**.
2. **Alerting → Notification policies → Edit default policy** → set **Default contact
   point** to that email (or add a nested policy matching label `env=prod`).
3. Back in each rule, confirm it resolves to that contact point — no per-rule routing
   needed once the default policy points at the email.
