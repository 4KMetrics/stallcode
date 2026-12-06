import type { APIRoute } from "astro";
import { stripeClient } from "../../../lib/stripe";
import { env } from "cloudflare:workers";

// Authless, token-keyed release for an abandoned checkout. The handoff token is an
// unguessable UUID minted server-side in /api/publish, so this can only free the
// reservation it belongs to — it cannot be used to unlock someone else's slug.
export const POST: APIRoute = async ({ request }) => {
  let ht = "";
  try {
    const body = (await request.json()) as { ht?: string };
    if (typeof body.ht === "string") ht = body.ht;
  } catch {
    return new Response(JSON.stringify({ error: "invalid request" }), { status: 400 });
  }
  if (!ht) return new Response(JSON.stringify({ error: "invalid request" }), { status: 400 });

  // Mirror the checkout.session.expired webhook branch (webhooks/stripe.ts:120-122):
  // expire the still-open Stripe session, then delete the reservation by token.
  const row = await env.DB.prepare(
    "SELECT stripe_session_id FROM slug_reservations WHERE handoff_token = ?"
  ).bind(ht).first<{ stripe_session_id: string | null }>();

  if (row?.stripe_session_id) {
    // Best-effort — an already-expired/completed session throws; that's fine, the
    // slug is still freed by the DELETE below.
    await stripeClient(env).checkout.sessions.expire(row.stripe_session_id).catch(() => {});
  }
  await env.DB.prepare("DELETE FROM slug_reservations WHERE handoff_token = ?").bind(ht).run();

  return Response.json({ ok: true });
};
