import type { APIRoute } from "astro";
import { env } from "cloudflare:workers";
import { hashToken } from "../../../../lib/auth";
import { requestOtp } from "../../../../lib/otp";
import { limited } from "../../../../lib/rate-limit";
import { emit } from "../../../../lib/telemetry";

const ok = () =>
  new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

export const POST: APIRoute = async ({ request, locals }) => {
  const { email } = (await request.json().catch(() => ({}))) as { email?: string };
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return ok(); // no enumeration

  // Existence first (the response is identical either way — no enumeration):
  // a flood of random emails must not buy a KV write each; D1 reads are orders
  // of magnitude cheaper than KV writes (docs/cost-bounds.md).
  const exists = await env.DB.prepare("SELECT 1 FROM users WHERE email=?")
    .bind(email.trim().toLowerCase())
    .first();
  if (!exists) return ok();

  // Rate-limit: max 3 sends per email per 15 min. Key on a hash, not the raw
  // email — no PII at rest in the counter table.
  const key = `otp_send:${await hashToken(email.trim().toLowerCase())}`;
  if (await limited(env, key, 3, 900)) return ok(); // silently rate-limited

  try {
    await requestOtp(env, email);
  } catch (e) {
    // Provider failure means no send: restore the user's 3/15-minute budget.
    // Keep the public response identical to unknown/rate-limited accounts; a
    // provider outage must not turn this unauthenticated route into an oracle.
    const rateLimitRollback = await env.DB.prepare(
      "UPDATE rate_limits SET count = MAX(count - 1, 0) WHERE key=?"
    ).bind(key).run().then(() => "restored", () => "failed");
    emit(env, locals?.cfContext, {
      event_type: "otp_send_error",
      outcome: "failed",
      rate_limit_rollback: rateLimitRollback,
      error: String(e),
    });
    return ok();
  }
  return ok();
};
