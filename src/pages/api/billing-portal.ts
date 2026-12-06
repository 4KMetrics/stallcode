import type { APIRoute } from "astro";
import { resolveSession, readSessionCookie } from "../../lib/auth";
import { selectUserPageId } from "../../lib/page-select";
import { createBillingPortalSession } from "../../lib/stripe";
import { emit } from "../../lib/telemetry";
import { env } from "cloudflare:workers";

/** Open the Stripe Customer Portal for the signed-in user's subscription so they
 *  can cancel or update billing themselves. */
export const POST: APIRoute = async ({ request, locals }) => {
  const raw = readSessionCookie(request);
  const session = raw ? await resolveSession(env, raw) : null;
  if (!session) return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });

  // A user can own several booths (comp + paid, or several paid). Open the portal
  // for the booth the dashboard is showing (?b=), validated as owned; no/foreign
  // ?b falls back to the default (subscribed/newest) booth.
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

  const url = await createBillingPortalSession(env, page.stripe_subscription_id);
  if (!url) {
    // createBillingPortalSession returns null when the subscription can't be
    // resolved — including a sub id orphaned by the Stripe account migration
    // (same root cause as the cancel-subscription 502s). Never a bare 502; a
    // friendly 503 the client can show, plus telemetry so it stays visible.
    emit(env, locals?.cfContext, { event_type: "billing_portal_error", outcome: "failed", page_id: pageId });
    return new Response(JSON.stringify({ error: "Couldn't open billing right now — try again shortly, or email contact@stallco.de." }), { status: 503 });
  }
  return Response.json({ url });
};
