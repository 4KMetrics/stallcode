import { sendOpsAlertEmail } from "../email";

// Daily automated answer to "did anyone pay and get nothing?" — replaces the
// manual LAUNCH.md day-1 SQL check. Emails the operator whenever unresolved
// paid_unfulfilled rows exist (provisioning failures AND failed duplicate
// refunds land there). Deliberately re-alerts every run until resolved.
// Returns the unresolved paid_unfulfilled count so the cron dispatcher can put it
// on the `cron` event (dashboard panel 1, "Owed right now"). Emailing stays here.
export async function runOpsWatch(env: Env, now: number): Promise<number> {
  const rows = await env.DB.prepare(
    "SELECT stripe_session_id, status, created_at FROM paid_unfulfilled WHERE resolved_at IS NULL ORDER BY created_at"
  ).all<{ stripe_session_id: string; status: string; created_at: number }>();
  if (rows.results.length === 0) return 0;

  const lines = rows.results.map(r => {
    const ageH = Math.round((now - r.created_at) / 3_600_000);
    return `- ${r.status} · session ${r.stripe_session_id} · ${ageH}h old`;
  });
  await sendOpsAlertEmail(
    env,
    `${rows.results.length} unresolved paid_unfulfilled row(s)`,
    `Customers may have paid and received nothing, or a duplicate-charge refund failed.

${lines.join("\n")}

Triage: docs/runbook.md → "paid_unfulfilled queue". Mark handled rows with:
wrangler d1 execute qr_db --remote --command "UPDATE paid_unfulfilled SET resolved_at=strftime('%s','now')*1000 WHERE stripe_session_id='...';"`
  );
  return rows.results.length;
}
