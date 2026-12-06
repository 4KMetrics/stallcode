// One wide, structured event per money-path unit of work, pushed unsampled to
// Grafana Cloud Loki. Labels are a fixed, tiny set (§3 cardinality budget);
// EVERYTHING high-cardinality (ids, emails, slugs, durations, errors) goes in the
// JSON line body, never a label. Best-effort by construction: a telemetry failure
// (missing config, network error, dying isolate) can NEVER throw into a money path.
//
// When an ExecutionContext is present (Astro routes: `locals.cfContext`) the push
// rides `ctx.waitUntil`, so it runs after the response is sent — zero added latency.
// When absent (cron jobs, provisioning helpers) it degrades to a fire-and-forget,
// unawaited, `.catch`'d promise. Either way, callers never await it and it never throws.

export interface EmitBody {
  event_type: string;
  outcome: string;
  [key: string]: unknown;
}

// PII firewall at the single chokepoint every event passes through. No call site
// deliberately emits an email, but `error: String(e)` forwards third-party error
// text verbatim, and email-provider failures love to echo the recipient address
// ("failed to deliver to vendor@..."). Redact on the SERIALIZED body so every
// current and future field is covered, not just `error`.
export function redactPii(serialized: string): string {
  return serialized.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email-redacted]");
}

export function emit(env: Env, ctx: ExecutionContext | undefined, body: EmitBody): void {
  try {
    const url = env.GRAFANA_LOKI_URL;
    const user = env.GRAFANA_LOKI_USER;
    const token = env.GRAFANA_LOKI_TOKEN;
    if (!url || !user || !token) return; // unconfigured → silent no-op

    const { event_type, outcome } = body;
    // Labels: bounded to ~35 streams. Nothing else goes here.
    const stream = { service: "stallcode", env: "prod", event_type, outcome };
    // Loki wants nanosecond epoch as a string; Date.now()*1e6 overflows Number precision.
    const ts = `${Date.now()}000000`;
    const payload = JSON.stringify({
      streams: [{ stream, values: [[ts, redactPii(JSON.stringify(body))]] }],
    });

    const push = fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Basic ${btoa(`${user}:${token}`)}`,
      },
      body: payload,
    })
      .then(() => {})
      .catch(() => {}); // swallow — telemetry never breaks a money path

    if (ctx?.waitUntil) ctx.waitUntil(push);
    // else: fire-and-forget. `push` is already running and already `.catch`'d.
  } catch {
    // btoa/JSON.stringify/etc — impossible-to-throw guarantee, belt and braces.
  }
}
