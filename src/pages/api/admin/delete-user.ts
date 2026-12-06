import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { timingSafeEqual } from "../../../lib/auth";
import { deleteUser, eraseByEmail } from "../../../lib/gdpr";

/**
 * Operator-run GDPR Art.17 / CCPA erasure. Resolves the user by email (normalized
 * the same way it is stored) and cascade-deletes all of their data. Admin-only.
 */
export const POST: APIRoute = async ({ request }) => {
  const auth = request.headers.get("authorization") ?? "";
  if (!env.ADMIN_SECRET || !timingSafeEqual(auth, `Bearer ${env.ADMIN_SECRET}`)) {
    return new Response("unauthorized", { status: 401 });
  }

  let body: { email?: string };
  try { body = await request.json() as { email?: string }; }
  catch { return Response.json({ error: "invalid request" }, { status: 400 }); }

  const email = (body.email ?? "").trim().toLowerCase();
  if (!email) return Response.json({ error: "email required" }, { status: 400 });

  const user = await env.DB.prepare("SELECT id FROM users WHERE email=?").bind(email).first<{ id: string }>();
  if (!user) {
    // No account, but the email may still live in paid_unfulfilled (paid checkout
    // that never provisioned) or one_shot_purchases (one-shot buyers never get an
    // account). Erasure must reach both: redact the PII, delete any uploaded logo,
    // keep the financial-record skeleton.
    const redacted = await eraseByEmail(env, email);
    if (redacted === 0) return Response.json({ deleted: false, reason: "no such user" }, { status: 404 });
    return Response.json({ deleted: true, deletedPages: 0, rowsRedacted: redacted });
  }

  const { deletedPages, failedSubscriptionCancels, failedCachePurges } = await deleteUser(env, user.id);
  return Response.json({ deleted: true, deletedPages, failedSubscriptionCancels, failedCachePurges });
};
