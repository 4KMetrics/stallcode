import { stripeClient } from "../stripe";

export async function runReservationCleanup(env: Env, now: number): Promise<void> {
  // Housekeeping only: a failed sweep must not stop the reservation release below.
  await env.DB.prepare("DELETE FROM rate_limits WHERE expires_at <= ?").bind(now).run()
    .catch((e) => console.error("cleanup: rate_limits sweep failed", e));
  const stale = await env.DB.prepare("SELECT slug, stripe_session_id FROM slug_reservations WHERE expires_at < ?").bind(now).all<{ slug: string; stripe_session_id: string }>();
  const stripe = stripeClient(env);
  for (const r of stale.results) {
    type StripeStatusFields = { status: string | null; payment_status: string | null };
    let session: StripeStatusFields | null = null;
    try { session = await stripe.checkout.sessions.retrieve(r.stripe_session_id) as unknown as StripeStatusFields; }
    catch (e) { console.error("cleanup: stripe retrieve failed", r.stripe_session_id, e); continue; }
    const dead = session?.status === "expired" || (session?.status === "complete" && session?.payment_status !== "paid");
    if (dead) await env.DB.prepare("DELETE FROM slug_reservations WHERE stripe_session_id=?").bind(r.stripe_session_id).run();
  }
}
