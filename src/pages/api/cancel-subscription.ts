import type { APIRoute } from "astro";
import { resolveSession, readSessionCookie } from "../../lib/auth";
import { selectUserPageId } from "../../lib/page-select";
import { stripeClient } from "../../lib/stripe";
import { emit } from "../../lib/telemetry";
import { env } from "cloudflare:workers";

/** Cancel the signed-in vendor's subscription at period end (NOT immediately) —
 *  they keep the page live for everything they've already paid for, matching the
 *  FAQ. customer.subscription.deleted fires only when the period actually ends,
 *  where the webhook already lapses the page. Idempotent: Stripe treats a repeat
 *  cancel_at_period_end:true as a no-op, so re-cancelling still returns ok. */
export const POST: APIRoute = async ({ request, locals }) => {
  const raw = readSessionCookie(request);
  const session = raw ? await resolveSession(env, raw) : null;
  if (!session) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });

  // A user can own several booths (comp + paid, or several paid). Cancel the one
  // the dashboard is showing (?b=), validated as owned; no/foreign ?b falls back
  // to the default (subscribed/newest) booth — same resolution as billing-portal.
  const requested = new URL(request.url).searchParams.get("b");
  const pageId = await selectUserPageId(env.DB, session.userId, requested);
  const page = pageId
    ? await env.DB.prepare(
        "SELECT stripe_subscription_id FROM booth_pages WHERE id=?"
      ).bind(pageId).first<{ stripe_subscription_id: string | null }>()
    : null;
  if (!page?.stripe_subscription_id) {
    return new Response(JSON.stringify({ error: "no active subscription" }), { status: 404 });
  }

  try {
    // `any`: current_period_end sits top-level on the pinned API version
    // (2025-02-24.acacia) but at the item level in the SDK's newer types — same
    // version-drift cast the webhook uses. Fall back to the item level either way.
    const sub = await stripeClient(env).subscriptions.update(page.stripe_subscription_id, {
      cancel_at_period_end: true,
    }) as any;
    const current_period_end = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end ?? null;
    // Record the scheduled cancel so the dashboard renders "cancels on <date>"
    // instead of the button, and it survives a reload (the old inline-only message
    // vanished on refresh, reading as if the cancel hadn't taken). Reuses the
    // existing cancel_reason column — it's the lapse marker too, but the page stays
    // 'active' until the period ends, so status keeps the two apart. invoice.paid
    // clears it on a successful renewal (re-activation). Stripe is the billing
    // source of truth, so a persist blip must not fail the (already-done) cancel.
    try {
      await env.DB.prepare("UPDATE booth_pages SET cancel_reason='user', updated_at=? WHERE id=? AND status='active'")
        .bind(Date.now(), pageId).run();
    } catch { /* dashboard just won't show the scheduled state until the webhook lapses it */ }
    return Response.json({ ok: true, current_period_end });
  } catch (e: unknown) {
    // resource_missing = the subscription doesn't exist on the current Stripe
    // account. Real cause seen in prod: booths provisioned on the pre-migration
    // (individual) account carry sub ids that don't exist on the new 4KM LLC
    // account. There's nothing to bill, so cancelling is idempotently "done" —
    // mark it and return ok rather than a scary 502. (Observability found the
    // 502 spam, 2026-07-07.)
    const code = (e as { code?: string; raw?: { code?: string } })?.code
      ?? (e as { raw?: { code?: string } })?.raw?.code;
    if (code === "resource_missing") {
      try {
        await env.DB.prepare("UPDATE booth_pages SET cancel_reason='user', updated_at=? WHERE id=? AND status='active'")
          .bind(Date.now(), pageId).run();
      } catch { /* best-effort */ }
      return Response.json({ ok: true, current_period_end: null });
    }
    // Genuine Stripe/transport failure: surface a clear message (503 upstream,
    // never a bare 502) and record it so it's visible in telemetry.
    emit(env, locals?.cfContext, { event_type: "cancel_error", outcome: "failed", page_id: pageId, error: String(e) });
    return new Response(JSON.stringify({ error: "Couldn't reach billing — try again in a moment, or email contact@stallco.de." }), { status: 503 });
  }
};
