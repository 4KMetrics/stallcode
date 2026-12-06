import { hmac } from "../auth";
import { sendPreRenewalEmail, sendRenewalEmail } from "../email";
import { emit } from "../telemetry";
import { RENEW_GRACE_MS } from "../provision";

const DAY = 24 * 60 * 60 * 1000;
const PRE_RENEWAL_LEAD_MS = 7 * DAY;

// Lapsed/grace stages email after the fact (cancellation, failed dunning); the
// pre-renewal stage warns yearly subscribers BEFORE the auto-charge. Monthly plans
// get no pre-renewal notice (12 nags/yr would train vendors to ignore email).
export const REMINDER_STAGES = [
  { id: "lapsed",   offsetDays: 0,   message: "has lapsed and is now read-only" },
  { id: "grace60",  offsetDays: 60,  message: "is read-only — renew to keep editing it before it's archived" },
  { id: "grace150", offsetDays: 150, message: "will be archived soon — last chance to renew" },
] as const;

export async function runRenewals(env: Env, now: number): Promise<void> {
  const pages = await env.DB.prepare(
    `SELECT bp.id, bp.slug, bp.expires_at, bp.status, bp.user_id, bp.cancel_reason, u.email, u.email_opt_out,
            (SELECT pu.amount_cents FROM purchases pu WHERE pu.page_id = bp.id AND pu.sku='base') AS base_amount_cents
     FROM booth_pages bp JOIN users u ON u.id = bp.user_id WHERE bp.status IN ('active','read_only')`
  ).all<{ id: string; slug: string; expires_at: number; status: string; user_id: string; cancel_reason: string | null; email: string; email_opt_out: number; base_amount_cents: number | null }>();

  for (const p of pages.results) {
    // Pre-renewal heads-up (yearly, active). The charge lands at period end =
    // expires_at - grace. Stage is keyed on that timestamp so each yearly cycle gets
    // exactly one notice. NOT gated on email_opt_out: this is account-status email —
    // a silent ~$50 charge a year later reads as fraud and becomes a dispute, which
    // is the exact thing this notice exists to prevent. The marketing opt-out only
    // silences the monthly scan report (scan-report.ts).
    // ponytail: plan detected via base purchase amount (>= $50 ⇒ yearly); add a
    // plan column if plan-switching in the portal ever changes it mid-life.
    const chargeAt = p.expires_at - RENEW_GRACE_MS;
    const yearly = (p.base_amount_cents ?? 0) >= 5000;
    if (yearly && p.status === "active" && now >= chargeAt - PRE_RENEWAL_LEAD_MS && now < chargeAt) {
      const claim = await env.DB.prepare("INSERT OR IGNORE INTO reminder_log (page_id, stage, sent_at) VALUES (?,?,?)")
        .bind(p.id, `pre_renewal:${chargeAt}`, now).run();
      if (claim.meta.changes !== 0) {
        const sig = await hmac(p.user_id, env.SESSION_HMAC_SECRET);
        const unsubscribeUrl = `${env.PUBLIC_SITE_URL}/api/unsubscribe?u=${p.user_id}&sig=${sig}`;
        try { await sendPreRenewalEmail(env, p.email, p.slug, p.base_amount_cents ?? 5000, `${env.PUBLIC_SITE_URL}/app`, unsubscribeUrl); }
        catch (e) { emit(env, undefined, { event_type: "email", outcome: "failed", kind: "pre_renewal", page_id: p.id, error: String(e) }); }
      }
    }

    // A vendor who canceled on purpose ('user') should not get "renew to bring it
    // back" / "last chance to renew" win-back nags (dunning copy meant for a
    // recoverable failed card): send one honest read-only confirmation and skip the
    // grace-stage pitches. A failed-card lapse ('payment' / unknown) keeps the
    // existing dunning sequence.
    const selfCanceled = p.cancel_reason === "user";
    for (const s of REMINDER_STAGES) {
      if (now < p.expires_at + s.offsetDays * DAY) break; // not yet due; later stages are further out
      if (selfCanceled && s.id !== "lapsed") continue;
      // Opted-out users still get the one honest "lapsed" status notice, but not the
      // grace60/grace150 pitches — those are win-back marketing in substance (GDPR Art.21),
      // and the unsubscribe confirmation page promises "no more renewal reminders".
      if (p.email_opt_out && s.id !== "lapsed") continue;
      // Claim the send atomically BEFORE emailing so a retry/concurrent run can't double-send.
      const claim = await env.DB.prepare("INSERT OR IGNORE INTO reminder_log (page_id, stage, sent_at) VALUES (?,?,?)")
        .bind(p.id, s.id, now).run();
      if (claim.meta.changes === 0) continue;
      const message = selfCanceled ? "was canceled at your request and is now read-only" : s.message;
      try { await sendRenewalEmail(env, p.email, p.slug, message, `${env.PUBLIC_SITE_URL}/app`, !selfCanceled); }
      catch (e) { emit(env, undefined, { event_type: "email", outcome: "failed", kind: "renewal", page_id: p.id, error: String(e) }); }
    }
  }
}
