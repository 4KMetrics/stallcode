# StallCode Grafana — money-path & ops observability

Versioned Grafana config for the wide events StallCode pushes to Grafana Cloud Loki
from `src/lib/telemetry.ts`. Every event carries the fixed label set
`{service="stallcode", env="prod", event_type, outcome}`; everything else (ids,
`kind`, `job`, `duration_ms`, `error`) lives in the JSON line body.

| File | What it is |
|------|-----------|
| `stallcode-dashboard.json` | Importable dashboard: Money, Webhook health, Failures, Email, Cron heartbeat, Edit-cap. |
| `alerts.md` | Two Grafana-managed alert rules (money bleeding, cron dead) with exact LogQL + click-path. |

## Import the dashboard (5 steps)

1. In Grafana Cloud, go to **Dashboards → New → Import**.
2. **Upload dashboard JSON file** and pick `stallcode-dashboard.json`.
3. At the bottom, bind the **Loki datasource** variable to **`grafanacloud-fourkm-logs`**.
4. Click **Import**.
5. On the dashboard, leave **env = prod** (the template var) and set the time range to
   **Last 24 hours** so the cron heartbeat has a full day to show gaps.

## Verify the pipe first

Before trusting a single panel, confirm events are actually landing. In **Explore**,
pick `grafanacloud-fourkm-logs` and run:

```logql
{service="stallcode"}
```

Log lines = the pipeline is live. Silence = fix ingestion (check
`GRAFANA_LOKI_URL/USER/TOKEN` secrets on the Worker) before reading dashboards or
arming alerts — `emit()` is a silent no-op when those are unset.

## Notes that will save you a confused hour

- A paid subscription surfaces as `webhook` outcome `provisioned`; a successful
  one-shot QR as `purchase` outcome `one_shot`; and its refund as `refund` outcome
  `one_shot`. The Money panel reflects those three live products.
- **`kind` and `job` are body fields, not labels**, so the Email and Cron panels use
  `| json` to group by them. Do not add them as stream labels — that would blow the
  cardinality budget the telemetry module deliberately protects.
- **`$__auto`** in the panel queries is Grafana's auto step macro; it resolves per
  panel width and time range — no need to hardcode a `[5m]` window.
