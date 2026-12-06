import { hmac } from "../auth";
import { sendScanReportEmail } from "../email";
import { emit } from "../telemetry";

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 30;

// Monthly "your booth got N scans" retention email — the biggest lever against
// churn. Counts scans over the trailing 30 days straight from scan_events (retained
// 90 days by the aggregation job, so the window is fully covered and there's no
// double-count with scan_aggregates). Idempotent per page per calendar month via
// reminder_log. Only emails pages that actually got scans — a "0 scans" email reads
// as "this isn't working" and would do the opposite of retain.
export async function runScanReport(env: Env, now: number): Promise<void> {
  const monthKey = new Date(now).toISOString().slice(0, 7); // "YYYY-MM"
  const stage = `scan_report:${monthKey}`;
  const cutoff = now - WINDOW_DAYS * DAY_MS;

  // email_opt_out=0: this is the marketing-shaped email the opt-out exists for.
  const pages = await env.DB.prepare(
    "SELECT bp.id, bp.slug, bp.user_id, u.email FROM booth_pages bp JOIN users u ON u.id = bp.user_id WHERE bp.status = 'active' AND u.email_opt_out = 0"
  ).all<{ id: string; slug: string; user_id: string; email: string }>();

  for (const p of pages.results) {
    const seen = await env.DB.prepare("SELECT 1 FROM reminder_log WHERE page_id=? AND stage=?").bind(p.id, stage).first();
    if (seen) continue;

    const row = await env.DB.prepare("SELECT COUNT(*) AS c FROM scan_events WHERE page_id=? AND scanned_at >= ?")
      .bind(p.id, cutoff).first<{ c: number }>();
    const count = row?.c ?? 0;
    if (count <= 0) continue; // prove value only where value exists

    // Claim the send atomically BEFORE emailing so a retry/concurrent run can't double-send.
    const claim = await env.DB.prepare("INSERT OR IGNORE INTO reminder_log (page_id, stage, sent_at) VALUES (?,?,?)")
      .bind(p.id, stage, now).run();
    if (claim.meta.changes === 0) continue;

    try {
      const sig = await hmac(p.user_id, env.SESSION_HMAC_SECRET);
      const unsubscribeUrl = `${env.PUBLIC_SITE_URL}/api/unsubscribe?u=${p.user_id}&sig=${sig}`;
      await sendScanReportEmail(env, p.email, p.slug, count, `${env.PUBLIC_SITE_URL}/app`, unsubscribeUrl);
    } catch (e) {
      // No ctx in a cron job → fire-and-forget emit (dashboard panel 5).
      emit(env, undefined, { event_type: "email", outcome: "failed", kind: "scan_report", page_id: p.id, error: String(e) });
    }
  }
}
