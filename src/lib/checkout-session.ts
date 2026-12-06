import { stripeClient } from "./stripe";
import { provisionFromCheckout } from "./provision";

/**
 * Authorize an INSTANT dashboard session for a *paid* Stripe Checkout Session,
 * ensuring the page is provisioned (idempotent with the webhook).
 *
 * SECURITY: the Stripe checkout email is self-asserted and mailbox-unverified, so
 * it is NOT proof of identity. We therefore mint an instant session ONLY by
 * atomically consuming the per-checkout one-time `instant_grant`, which provisioning
 * set to 1 solely for a brand-new account (an email with no prior user). Returns
 * null — meaning "no instant login, use the emailed claim link / OTP / OAuth" —
 * when the account pre-existed (grant is 0, blocks account takeover) or the grant
 * was already consumed (a replayed return URL from history is inert).
 */
export async function ownerFromCheckoutSession(
  env: Env,
  sessionId: string
): Promise<{ userId: string } | null> {
  if (!sessionId || !sessionId.startsWith("cs_")) return null;

  let session: any;
  try {
    session = await stripeClient(env).checkout.sessions.retrieve(sessionId);
  } catch {
    return null;
  }
  // 'paid' for a normal charge; 'no_payment_required' for a $0 checkout (100%-off promo
  // or launch smoke test). Both mean the session completed — instant login stays safe
  // because it is gated by the one-time instant_grant below, not by payment_status.
  if (!session || (session.payment_status !== "paid" && session.payment_status !== "no_payment_required")) return null;

  const email = (session.customer_details?.email ?? session.customer_email ?? "").trim().toLowerCase();
  const handoffToken: string | undefined = session.metadata?.handoff_token;
  const slug: string | undefined = session.metadata?.slug;
  // Subscription id + plan MUST be threaded through: when this return-path race
  // beats the webhook, this is the row's only chance to record them. Without the
  // subscription id, invoice.paid/subscription.deleted never match the page and it
  // silently lapses while Stripe keeps billing.
  const subscriptionId: string | undefined =
    typeof session.subscription === "string" ? session.subscription : session.subscription?.id;
  const plan = session.metadata?.plan === "yearly" ? "yearly" : "monthly";
  if (!email || !handoffToken) return null;

  // Ensure the page exists (idempotent; the webhook may have provisioned already).
  if (slug) {
    await provisionFromCheckout(env, { id: session.id, customerEmail: email, handoffToken, slug, subscriptionId, plan });
  }

  // Atomically consume the one-time instant-login grant. Only a brand-new account
  // ever had it set to 1; the UPDATE flips exactly one row at most, so concurrent
  // return-URL loads and replays cannot double-mint. changes !== 1 => not authorized.
  const consumed = await env.DB.prepare(
    "UPDATE booth_pages SET instant_grant=0 WHERE handoff_token=? AND instant_grant=1"
  ).bind(handoffToken).run();
  if (consumed.meta.changes !== 1) return null;

  const page = await env.DB.prepare("SELECT user_id FROM booth_pages WHERE handoff_token=?")
    .bind(handoffToken).first<{ user_id: string }>();
  return page ? { userId: page.user_id } : null;
}
